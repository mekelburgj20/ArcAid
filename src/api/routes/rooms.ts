import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { getDatabase } from '../../database/database.js';
import { logInfo, logError, logWarn } from '../../utils/logger.js';
import { requireAuth, requireRoomAccess, requireLinkedUser, asLinkedAccount, optionalDiscordUser, optionalUser, roomVisibilityGate, requireNotBanned } from '../middleware.js';
import type { TokenPayload } from '../auth.js';
import { validate } from '../validate.js';
import { DELETED_USER_SENTINEL, isProviderUserId, isDiscordUserId } from '../../utils/identityProvider.js';
import { DELETED_PLAYER_LABEL } from '../../services/PlayerProfileResolver.js';
import { iscoredDeletesAllowed, iscoredEntryInUse, iscoredLocksOnComplete, ISCORED_DELETES_DISABLED_MESSAGE, ISCORED_ENTRY_IN_USE_MESSAGE, type IScoredCreds } from '../../utils/iscoredCreds.js';
import { nextRotationIso } from '../../utils/cronUtils.js';
import { roomTimezone, resolveTimezone, isValidTimeZone, ROOM_TIMEZONE_KEY } from '../../utils/roomTimezone.js';
import { UI_FLOOR_KEY, isFloorChoice, roomFloorSetting } from '../../utils/floorSetting.js';
import { DISCORD_COMMAND_POLICY_KEY, serializeCommandPolicy } from '../../utils/discordCommandPolicy.js';
import { DISCORD_ANNOUNCE_ROUTES_KEY, serializeAnnounceRoutes } from '../../utils/discordAnnounceRoutes.js';
import {
    CHAT_RESPONSES_SELECTION_KEY, serializeChatSelection, listChatResponseOptions,
} from '../../services/ChatResponseSettingsService.js';
import { DISCORD_SCORE_POSTS_TOP_N_KEY, serializeScorePostsTopN } from '../../utils/discordScorePosts.js';
import {
    CreateTournamentSchema, UpdateTournamentSchema, ToggleTournamentActiveSchema,
    SettingsSchema,
    HistoryQuerySchema, MergePlayerSchema,
    CreateRankingGroupSchema, UpdateRankingGroupSchema,
    CreateLocalAdminSchema,
    AssignStyleSchema,
    AssignImageSchema,
    AssignFramingSchema,
    AssignRankingGroupStyleSchema,
    StyleUploadSchema,
    CommunityScoreSchema,
    ScoreSubmissionSchema,
    FreeplayScoreSchema,
    GameProposalSchema,
    ImportCsvPreviewSchema,
    ImportCsvCommitSchema,
    ScoreImportRowSchema,
    ScoreImportPreviewSchema,
    ScoreImportCommitSchema,
    GameCommentSchema,
    EditCommentSchema,
    DecidePickExceptionSchema,
    PickGameSchema,
    ReorderQueueSchema,
    CardOrderSchema,
    UpdateGameStateSchema,
    DeleteGameStateSchema,
    SyncIScoredActionSchema,
    RoomScoresQuerySchema,
    CorrectScoreSchema,
    AlsoCountSchema,
    CreateBanSchema,
    SetPickDispositionSchema,
    AdminSetPickDispositionSchema,
    AdminQueueOnBehalfSchema,
    RotationLogQuerySchema,
    SeasonPollCreateSchema,
    SeasonPollUpdateSchema,
    SeasonPollReorderSchema,
    SeasonPollPositionSchema,
    SeasonCandidatesQuerySchema,
    AddGameSchema, AddGameByHandSchema,
    RoomMessageSchema,
} from '../schemas.js';
import { handleRoomGameLink } from '../roomGameLink.js';
import { SeasonPollService, SeasonPollError, type SeasonTournamentRow } from '../../services/SeasonPollService.js';
import { SeasonConfigError, TournamentFormatLockedError } from '../../services/TournamentService.js';
import { RotationAuditService } from '../../services/RotationAuditService.js';
import { writeLimiter, pickLimiter, pickAlertsLimiter, guestContentLimiter, authLimiter, addGameSearchLimiter, roomMessageLimiter } from '../rateLimit.js';
import { isAllowedImage } from '../uploadValidation.js';
import { withUploadErrors } from '../uploadMiddleware.js';
import { TournamentEngine } from '../../engine/TournamentEngine.js';
import { createIScoredBoardAfterActivation } from '../../engine/iscoredBoardAfterActivation.js';
import type { StatsWindowFilters } from '../../services/StatsService.js';
// IScoredClient is constructed inside IScoredSessionRegistry; routes acquire
// sessions via the registry, never directly.
import {
    passesplatformRules, parsePlatformsList, parseTournamentRules,
    hasAnyPlatformRules, legacyPlatformsForEngine, deviceMatchTokens,
    emptyTournamentRules, resolveSubmittablePlatforms, firstQualifyingVariant,
    type TournamentRules, type QualificationVariant,
} from '../../utils/platformRules.js';
import { deleteScorePhotoFiles } from '../../utils/scorePhotoCleanup.js';
import { scoreOnCardSql } from '../../utils/gameRunWindow.js';
import { QUEUE_LEAVE_SET_SQL } from '../../utils/queueOrder.js';
import {
    checkPickQueueEligibility, pollPickedRefusal, pollPickedStatusLine, findActiveTwin, getPlayerQueue, queueGameOnBehalf,
    PICK_QUEUE_MAX, compactQueue, cooldownDaysFromLastPlayed, pickInCooldown, withHoldFacts,
    notifyQueuedOnBehalf, queueOrderSql,
} from '../../services/PickQueueService.js';
import { runCountsForGame } from '../../services/GameCooldownService.js';
import { trackBackground } from '../../utils/backgroundTasks.js';
import { normalizeSubmitterUserId } from '../../services/SubmissionContextService.js';
import { TournamentService } from '../../services/TournamentService.js';
import { GameLibraryService } from '../../services/GameLibraryService.js';
import { RoomGameTagsService } from '../../services/RoomGameTagsService.js';
import { raSearchHandler, raImportHandler } from '../raCatalogueHandlers.js';
import { GameRoomSettingsService } from '../../services/GameRoomSettingsService.js';
import { GameRoomService } from '../../services/GameRoomService.js';
import { AdminService } from '../../services/AdminService.js';
import { getDashboardData } from '../../services/DashboardService.js';
import { RatingService } from '../../services/RatingService.js';
import { normalizeRatingPlatform, PlatformUnsupportedError } from '../../utils/ratingTarget.js';
import { RoomScoresService } from '../../services/RoomScoresService.js';
import { TournamentScoresService } from '../../services/TournamentScoresService.js';
import {
    TableScoreRemovalService, RemovalRefusedError, RemovalStoppedError, removalCountsText, type RemovalPreview, type RemovalTarget,
} from '../../services/TableScoreRemovalService.js';
import { ScoreProvenanceService } from '../../services/ScoreProvenanceService.js';
import { AuditService } from '../../services/AuditService.js';
import { IdentityLinkService } from '../../services/IdentityLinkService.js';
import { ActivityLogService, fmtScore } from '../../services/ActivityLogService.js';
import { isAutoScoreSource } from '../../services/AutoScoreSuppressionService.js';
import { activityRequestContext } from '../../utils/activityRequestContext.js';
import { AtGamesJoinService } from '../../services/AtGamesJoinService.js';
import { describeChanges, diffSettings, diffTournament, tournamentSnapshotForDiff, ROOM_TOGGLES_DEFAULT_ON } from '../../utils/activityDiff.js';
import { checkEventSubmission, checkAttemptLimitSubmission, checkSanctionedTypedSubmission } from '../../services/EventSubmissionGate.js';
import { TournamentEntryService } from '../../services/TournamentEntryService.js';
import { EventService, EventConfigError, type EventRoundInput } from '../../services/EventService.js';
import { EventSlugService } from '../../services/EventSlugService.js';
import { PreferencesService } from '../../services/PreferencesService.js';
import { onlyRowOfItsNameSql } from '../../utils/catalogueNameSql.js';
import { modeForCatalogueType } from '../../utils/catalogueType.js';
import { ADD_GAME_GROUPS, AddGameError, AddGameService, type AddGameGroup, type AddOutcome } from '../../services/AddGameService.js';
import { NotAnImageError } from '../../services/CatalogueArtService.js';
import { atgamesVariantsForFeatures, factsForFeatures } from '../../utils/availabilityFacts.js';
import { GameProposalService, matchRefusal, resolveProposalPlatforms } from '../../services/GameProposalService.js';
import {
    isMachineReportedScore, MACHINE_SCORE_NOT_EDITABLE_MESSAGE, SELF_CORRECTION_LOCKED_MESSAGE,
} from '../../utils/scoreCorrectionPolicy.js';

const router = Router({ mergeParams: true });

const roomAssetUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 30 * 1024 * 1024 }, // 30 MB
    fileFilter: (req, file, cb) => {
        if (['image/png', 'image/apng', 'image/jpeg', 'image/webp'].includes(file.mimetype)) {
            cb(null, true);
        } else {
            req._uploadRejectedFile = { mimetype: file.mimetype, originalname: file.originalname };
            cb(new Error('Only PNG, APNG, JPEG, and WebP images are allowed'));
        }
    },
});

/**
 * Rotation-log actor for an admin-initiated decision (v2.146.0).
 *
 * Resolves the acting identity exactly the way the explicit `AuditService.log`
 * writes in this file already do, so the rotation trail and the audit log name
 * the same person for the same click.
 */
function adminActor(req: { user?: TokenPayload }): string {
    return `admin:${req.user?.discordId || req.user?.username || req.user?.localAdminId || 'unknown'}`;
}

/**
 * v2.54.0 username lock — shared by the three web submit handlers
 * (`/submit-score`, `/freeplay-score`, `/community-scores`).
 *
 * v2.79.0 (login mandate): all three handlers now sit behind `requireLinkedUser`,
 * so `req.user.discordId` is always present (covers Google logins too, via the
 * namespaced `google:*` ids) — the guest/free-text branch this helper used to
 * have is gone. The client-supplied name is DISCARDED and
 * `UserProfileService.resolveSubmitName` returns the caller's canonical room
 * name (`room_members.display_name` → `user_profiles.display_name` → JWT
 * `username` claim → id). Renames go through Account Settings, not the score
 * modal.
 *
 * Still returns a discriminated union (rather than a bare `string`) to match
 * `ensureProvenanceAllowed`'s shape and keep callers' `if (!x.ok) return ...`
 * pattern uniform.
 */
/**
 * v2.213.0 - the room write gate (`RoomAccessService.checkMayWrite`) for the
 * web submit routes and `/pick-game`. Under `JOIN_POLICY` `discord_role` or
 * `approval` a non-member is refused with 403 `JOIN_REQUIRED` BEFORE any write
 * (before the name claim, the photo, the score). Answers true when it sent
 * the refusal.
 */
async function refuseNonMemberWrite(
    req: { user?: TokenPayload },
    res: { status: (n: number) => { json: (b: unknown) => unknown } },
    roomId: string,
    scoreContext?: { gameName?: string | null; score?: number | null },
): Promise<boolean> {
    const { RoomAccessService } = await import('../../services/RoomAccessService.js');
    const access = await RoomAccessService.checkMayWrite(roomId, req.user?.discordId, req.user ?? null);
    if (access.ok) return false;
    if (scoreContext) {
        logScoreRefusal(req, roomId, { ...scoreContext, gate: 'membership', code: access.code, message: access.message });
    }
    res.status(403).json({ error: access.message, code: access.code, roles: access.roleNames ?? [] });
    return true;
}

/**
 * G14 (ADR 0037) - a typed score refused by a gate is a `problem` row in the
 * room's activity log (it otherwise leaves no trace). Never throws.
 */
function logScoreRefusal(
    req: { user?: TokenPayload },
    roomId: string,
    ctx: {
        gameName?: string | null; score?: number | null; tournamentId?: string | null;
        gate: string; code?: string | null; message?: string | null;
    },
): void {
    const game = ctx.gameName || 'a game';
    const scoreText = typeof ctx.score === 'number' ? `Score ${fmtScore(ctx.score)}` : 'Score';
    void ActivityLogService.record({
        roomId,
        category: 'score',
        eventType: 'score_refused',
        severity: 'problem',
        userId: req.user?.discordId ?? null,
        tournamentId: ctx.tournamentId ?? null,
        gameName: ctx.gameName ?? null,
        source: 'web',
        score: typeof ctx.score === 'number' ? ctx.score : null,
        summary: `${scoreText} on ${game} refused (${ctx.gate})${ctx.message ? `: ${ctx.message}` : ''}`,
        details: { gate: ctx.gate, code: ctx.code ?? null, reasons: ctx.message ? [ctx.message] : [] },
    });
}

async function resolveSubmitUsername(
    req: { user?: { discordId?: string; username?: string } },
    roomId: string,
): Promise<{ ok: true; username: string } | { ok: false; error: string }> {
    const discordUserId = req.user!.discordId!;
    const { UserProfileService } = await import('../../services/UserProfileService.js');
    return {
        ok: true,
        username: await UserProfileService.resolveSubmitName({
            discordUserId,
            roomId,
            jwtUsername: req.user?.username ?? null,
        }),
    };
}

/**
 * v2.53.0 (ADR 0016): server-side re-validation of a submission's `engine` +
 * `device` pair, and derivation of the legacy `platform` value the read paths
 * still consume.
 *
 * Replaces `ensurePlatformAllowed`, which returned `null` for "allowed" — a
 * shape in which a partially-validated result is indistinguishable from
 * success. `ScoreProvenanceService.validate` returns a discriminated union
 * instead, so an unvalidated axis cannot fall through: callers can only reach
 * the resolved values through `ok: true`, and every early return is an
 * explicit `ok: false` with a user-facing message.
 */
async function ensureProvenanceAllowed(opts: {
    roomId: string;
    gameName: string;
    engine: string;
    device: string;
    /**
     * v2.155.2 — the tournament this submission has ALREADY been resolved to
     * (an event round's own tournament, or `SubmissionGameResolver`'s ACTIVE
     * winner for a rotation submit) — when set, rules are read from EXACTLY
     * that tournament, no further lookup. `null` (not `undefined`) means "the
     * resolver ran and found no ACTIVE tournament" — still authoritative,
     * still no further lookup. Omit only when nothing has been resolved yet
     * (falls back to resolving by name/gameId, same as the write side).
     */
    tournamentId?: string | null;
    gameId?: string | null;
}) {
    return ScoreProvenanceService.validateForRoomGame(
        opts.roomId, opts.gameName, opts.engine, opts.device,
        { tournamentId: opts.tournamentId, gameId: opts.gameId },
    );
}

// --- Public endpoints (no auth) ---

// Portal info
//
// NOTE (v2.39.0 recon): this room-scoped portal has no FE consumers — every
// public page resolves slug->room via the SEPARATE slug-keyed `GET /api/portal`
// in global.ts (see admin-ui/src/lib/portal.ts), which is where join_policy +
// viewer_status actually need to live for the FE join-gate to work (done
// there too). Updated here as well for parity/back-compat in case anything
// starts calling this room-scoped form.
router.get('/:roomId/portal', async (req, res) => {
    try {
        const db = await getDatabase();
        const room = await GameRoomService.getById(req.params.roomId as string);
        if (!room) return res.status(404).json({ error: 'Room not found' });

        // S22 Phase 2 (v2.44.0) — parity with the slug-keyed GET /api/portal
        // in global.ts. This room-scoped variant has no FE consumers today
        // (see the note above), but kept consistent in case that changes.
        if (room.suspended_at) {
            return res.json({ suspended: true, name: room.name, slug: room.slug });
        }

        const uiTheme = await GameRoomSettingsService.get(room.id, 'UI_THEME');
        const adminTheme = await GameRoomSettingsService.get(room.id, 'ADMIN_THEME');
        const uiFloor = roomFloorSetting(await GameRoomSettingsService.get(room.id, UI_FLOOR_KEY));
        const { RoomAccessService } = await import('../../services/RoomAccessService.js');
        const joinPolicy = await RoomAccessService.getJoinPolicy(room.id);
        const authHeader = req.headers['authorization'];
        const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
        const { verifyToken } = await import('../auth.js');
        const payload = bearer ? verifyToken(bearer) : null;
        const viewerStatus = await RoomAccessService.getViewerStatus(payload, room.id);
        res.json({
            slug: room.slug,
            name: room.name,
            description: room.description || '',
            logo_url: room.logo_url || null,
            ui_theme: uiTheme || 'dark',
            admin_theme: adminTheme || 'dark',
            ui_floor: uiFloor,
            join_policy: joinPolicy,
            viewer_status: viewerStatus,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/portal):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Scoreboard config (public — returns SCOREBOARD_*, LOGO_*, KIOSK_*, and GLOBAL_CARD_* settings)
// v2.39.0 — deliberately NOT adding JOIN_POLICY here: the portal endpoints
// (this file + global.ts) are the single source of truth for join_policy so
// FE branching doesn't have two places to check.
router.get('/:roomId/scoreboard-config', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        // m1 fix (S22 Phase 2 adversarial review) — this route registers
        // BEFORE roomVisibilityGate (same structural bypass as portal above),
        // so a suspended room's scoreboard-config was reachable by anyone.
        // Approval-room behavior is intentionally untouched — only suspension
        // gates here.
        const { RoomAccessService } = await import('../../services/RoomAccessService.js');
        if (await RoomAccessService.isSuspended(roomId)) {
            return res.status(403).json({ error: 'This room has been suspended pending review.', code: 'ROOM_SUSPENDED' });
        }
        const allSettings = await GameRoomSettingsService.getAll(roomId);
        const config: Record<string, string> = {};
        // DISCORD_ENABLED is an explicit inclusion (not prefix-matched like the
        // rest of this list) — FE call sites read `config.DISCORD_ENABLED` from
        // THIS endpoint's response for Discord-integration-aware UI.
        const EXPLICIT_KEYS = ['DISCORD_ENABLED'];
        for (const [key, value] of Object.entries(allSettings)) {
            if (key.startsWith('SCOREBOARD_') || key.startsWith('LOGO_') || key.startsWith('KIOSK_') || key.startsWith('GLOBAL_CARD_') || EXPLICIT_KEYS.includes(key)) {
                config[key] = value;
            }
        }
        res.json(config);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/scoreboard-config):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.39.0 — the ONE gate seam. Everything registered below this line for a
// given :roomId is subject to the approval-room view gate; portal +
// scoreboard-config above stay reachable for everyone by virtue of being
// registered first (Express never falls through to this middleware for a
// request either of those handlers already answered).
router.use('/:roomId', roomVisibilityGate);

// Members / Players (v2.42.0) — registered AFTER roomVisibilityGate so this
// is automatically public for 'open' rooms and members/admins/super-only for
// 'approval' rooms, same as every other route below the gate. requireAuth is
// deliberately NOT added — the gate IS the access control (mirrors how
// leaderboard/stats public reads are unauthenticated).
router.get('/:roomId/members', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { RoomRosterService } = await import('../../services/RoomRosterService.js');
        // Response is a bare array (contract D1) — the FE independently reads
        // join_policy off `getPortal(slug)` (already fetched/cached by
        // PublicLayout, zero extra network cost) to decide labels/columns,
        // so this endpoint doesn't need to duplicate that field.
        const { members } = await RoomRosterService.getRoster(roomId);
        res.json(members);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/members):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Game info by ID (public — used by QR code score submission page)
router.get('/:roomId/games/:gameId/info', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const db = await getDatabase();
        const game = await db.get(`
            SELECT g.id, g.name, g.status
            FROM games g
            JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND t.game_room_id = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found' });
        const requirePhoto = await GameRoomSettingsService.get(roomId, 'REQUIRE_SCORE_PHOTO');
        res.json({ id: game.id, name: game.name, status: game.status, requirePhoto: requirePhoto === 'true' });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/:gameId/info):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Leaderboard
router.get('/:roomId/leaderboard', async (req, res) => {
    try {
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        const boards = await LeaderboardService.getActiveLeaderboards(req.params.roomId as string);
        // B36 — an event round's card links to the event's readable address.
        // `witnessFlagMode` marks event rounds, so other rooms pay no query.
        const eventSlugs = boards.some((lb: any) => lb.witnessFlagMode)
            ? await EventSlugService.forRoom(req.params.roomId as string)
            : null;
        const leaderboards = eventSlugs
            ? boards.map((lb: any) => (lb.witnessFlagMode && lb.tournamentId
                ? { ...lb, eventSlug: eventSlugs.get(lb.tournamentId) ?? null }
                : lb))
            : boards;

        // Identify the viewer from a player token, then resolve their FULL
        // identity — discord_user_id + ALL mapped iScored aliases — so the
        // viewerEntry matches the same partition the leaderboard collapses by
        // (COALESCE(submitted_by_user_id, 'iscored:'||LOWER(iscored_username))).
        // S4 fix: pre-S4 this matched one arbitrary alias, so multi-alias users
        // (and users whose row collapsed under their discord_user_id) saw no rank.
        let viewerDiscordId: string | null = null;
        const viewerAliases = new Set<string>();
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            try {
                const { verifyToken } = await import('../auth.js');
                const payload = verifyToken(authHeader.slice(7));
                if (payload?.discordId) {
                    viewerDiscordId = await IdentityLinkService.resolveCanonical(payload.discordId);
                    const db = await getDatabase();
                    const aliasRows = await db.all(
                        'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ?',
                        viewerDiscordId
                    ) as Array<{ iscored_username: string }>;
                    for (const a of aliasRows) viewerAliases.add(a.iscored_username.toLowerCase());
                    if (payload.username) viewerAliases.add((payload.username as string).toLowerCase());
                }
            } catch {
                // Invalid token — ignore, viewer is anonymous
            }
        }

        if (viewerDiscordId) {
            const annotated = leaderboards.map((lb: any) => {
                const viewerEntry = lb.rankings.find((r: any) =>
                    r.discord_user_id === viewerDiscordId
                    || viewerAliases.has((r.iscored_username || '').toLowerCase())
                ) || null;
                return { ...lb, viewerEntry };
            });
            return res.json(annotated);
        }

        res.json(leaderboards);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/leaderboard):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Returns the canonical-id list of platforms available to tournament rules
 * in this room: catalogue platforms ∪ room-specific tags. Powers the
 * tournament platform-rules picker (Must / Must Not be available on).
 */
router.get('/:roomId/platforms/available', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        const rows = await db.all(`
            SELECT DISTINCT j.value AS platform
            FROM global_games gg, json_each(gg.platforms) j
            WHERE gg.status = 'approved' AND j.value != ''
            ORDER BY platform
        `) as Array<{ platform: string }>;
        // `normalizeCataloguePlatformId`, NOT the old taxonomy's
        // `normalizePlatform`: an engine id in the catalogue (or in a room tag)
        // must survive this fold intact — `fx` would otherwise be re-legacied
        // to `pinball_fx` on its way into the tournament rules picker. Legacy
        // ids normalize exactly as before.
        const { normalizeCataloguePlatformId } = await import('../../utils/platformRules.js');
        const seen = new Set<string>();
        const out: string[] = [];
        for (const r of rows) {
            const id = normalizeCataloguePlatformId(r.platform);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
        }
        // Union with room-specific custom tags.
        const tags = await RoomGameTagsService.getDistinctTagsForRoom(roomId);
        for (const tag of tags) {
            const id = normalizeCataloguePlatformId(tag);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
        }
        res.json({ platforms: out.sort() });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/platforms/available):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/leaderboard/:gameId', async (req, res) => {
    try {
        const { LeaderboardService, eventOverlayExtras } = await import('../../services/LeaderboardService.js');
        const gameId = req.params.gameId as string;
        const qs = (key: string): string | null => {
            const v = req.query[key];
            return typeof v === 'string' && v.trim() ? v.trim() : null;
        };
        // v2.58.0 (ADR 0016): `?engine=` / `?device=` are authoritative.
        const engineFilter = qs('engine');
        const deviceFilter = qs('device');
        // v2.5.0 `?platform=` survives as a deprecated alias — bookmarks, OG
        // links and older Discord messages carry it. It resolves through
        // LEGACY_PLATFORM_MAP to the same two axes, so it can no longer disagree
        // with what the tab strip offers. Ignored when either new param is given.
        const platformFilter = (engineFilter || deviceFilter) ? null : qs('platform');

        // v2.190.0 (W22): an event round's board is derived from its round board
        // (ranked as the standings rank it, each row carrying its witness
        // verdict, plus `notCounted`). Absent for every other game.
        // v2.192.0 (W52): the three getters below now apply the same overlay
        // themselves; it is computed ONCE here (for the extras) and the getter
        // is skipped when it exists, so the round board is not built twice.
        const eventOverlay = (await LeaderboardService.getEventRoundOverlays(
            [gameId], { engine: engineFilter, device: deviceFilter, platform: platformFilter },
        )).get(gameId);

        const rankings = eventOverlay
            ? eventOverlay.rankings
            : (engineFilter || deviceFilter)
                ? await LeaderboardService.getForGameByProvenance(gameId, { engine: engineFilter, device: deviceFilter })
                : platformFilter
                    ? await LeaderboardService.getForGameByPlatform(gameId, platformFilter)
                    : await LeaderboardService.getForGame(gameId);

        // Distinct provenance always returned so the FE can render its tab strip
        // regardless of which view the user is currently looking at.
        const { engines: distinctEngines, devices: distinctDevices } =
            await LeaderboardService.getDistinctProvenance(gameId);
        const distinctPlatforms = await LeaderboardService.getDistinctPlatforms(gameId);

        const db = await getDatabase();
        const game = await db.get(`
            SELECT g.name as game_name, t.name as tournament_name, g.tournament_id,
                   COALESCE(gl.local_image_path, gl.wheel_image_path, gl.image_url, gg.local_image_path, gg.wheel_image_path, gg.image_url) AS image_url,
                   gl.id AS linked_id
            FROM games g
            LEFT JOIN tournaments t ON g.tournament_id = t.id
            LEFT JOIN global_games gl ON gl.id = g.global_game_id AND gl.status = 'approved'
            LEFT JOIN global_games gg ON gl.id IS NULL AND LOWER(gg.name) = LOWER(TRIM(g.name)) AND gg.status = 'approved' AND ${onlyRowOfItsNameSql('gg')}
            WHERE g.id = ?
        `, gameId);
        // v2.292.4: a name no catalogue row holds exactly gets the card's own
        // fallback art (one normalized-name or alias match).
        if (game && !game.linked_id && !game.image_url && game.game_name) {
            const { GameArtService } = await import('../../services/GameArtService.js');
            game.image_url = (await GameArtService.artForNames([game.game_name])).get(GameArtService.key(game.game_name)) ?? null;
        }

        res.json({
            gameId,
            gameName: game?.game_name || 'Unknown',
            tournamentName: game?.tournament_name || 'Untracked',
            // v2.166.0 — so the game page can fetch the tournament's public
            // integrity read (mode + verdict map) for the board badges.
            tournamentId: game?.tournament_id ?? null,
            imageUrl: game?.image_url || null,
            rankings,
            ...eventOverlayExtras(eventOverlay),
            /**
             * v2.58.0 (ADR 0016): `engine` + `device` (and `distinctEngines` /
             * `distinctDevices`) are the AUTHORITATIVE provenance fields.
             * `platform` / `distinctPlatforms` are deprecated aliases derived
             * from them — they exist so bookmarked `?platform=` links and any
             * unmigrated client keep working, and are removed once tournament
             * rules stop reading the legacy column.
             */
            provenanceAuthority: 'engine_device',
            engine: engineFilter,
            device: deviceFilter,
            distinctEngines,
            distinctDevices,
            platform: platformFilter,
            distinctPlatforms,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/leaderboard/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/leaderboard/:gameId/submissions', async (req, res) => {
    try {
        const gameId = req.params.gameId as string;
        const db = await getDatabase();
        // `history_id` (v2.149.1) — the `score_history` row this submissions
        // row was computed from, so the admin Manage Scores modal can offer a
        // CORRECTION (which is keyed on score_history.id) beside its delete.
        //
        // Matched on an EXACT score, not "the player's best": submissions IS
        // best-per-player-per-game, so the row that produced it is the one
        // holding the same number. An inexact match would hand the pencil a
        // different score than the one on screen. Oldest wins a tie, mirroring
        // the `ORDER BY score DESC, created_at ASC` recompute in
        // `ScoreHistoryService`. No match (legacy rows that predate
        // score_history) → NULL → the FE simply shows no pencil.
        //
        // `scoreOnCardSql`, not `game_id`: that column is a transient pointer,
        // NULL on every modern web submission (v2.75.1 doctrine), and a name
        // alone would open another tournament's score.
        const submissions = await db.all(`
            SELECT s.id, s.iscored_username, s.score, s.timestamp, s.photo_url,
                   (SELECT sh.id FROM score_history sh
                     WHERE sh.game_room_id = COALESCE(g.game_room_id, t.game_room_id)
                       AND ${scoreOnCardSql('sh', 'g')}
                       AND LOWER(sh.iscored_username) = LOWER(s.iscored_username)
                       AND sh.score = s.score
                       AND sh.orphaned_at IS NULL
                     ORDER BY sh.created_at ASC
                     LIMIT 1) AS history_id,
                   -- 2026-10-25: the same row's source, so the pencil is not
                   -- offered on a machine-reported (Witness) score.
                   (SELECT sh.source FROM score_history sh
                     WHERE sh.game_room_id = COALESCE(g.game_room_id, t.game_room_id)
                       AND ${scoreOnCardSql('sh', 'g')}
                       AND LOWER(sh.iscored_username) = LOWER(s.iscored_username)
                       AND sh.score = s.score
                       AND sh.orphaned_at IS NULL
                     ORDER BY sh.created_at ASC
                     LIMIT 1) AS history_source
            FROM submissions s
            JOIN games g ON g.id = s.game_id
            LEFT JOIN tournaments t ON t.id = g.tournament_id
            WHERE s.game_id = ?
              AND s.orphaned_at IS NULL
            ORDER BY LOWER(s.iscored_username), s.score DESC
        `, gameId);
        res.json(submissions);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/leaderboard/:gameId/submissions):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Rankings
router.get('/:roomId/rankings', async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        const data = await RankingService.getActiveWithRankings(req.params.roomId as string);
        res.json(data);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/rankings):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/ranking-groups', async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        const groups = await RankingService.getAll(req.params.roomId as string);
        res.json(groups);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ranking-groups):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/ranking-groups/:id', async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        const group = await RankingService.getById(req.params.id as string);
        if (!group) return res.status(404).json({ error: 'Ranking group not found' });
        res.json(group);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ranking-groups/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/ranking-groups/:id/rankings', async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        const group = await RankingService.getById(req.params.id as string);
        if (!group) return res.status(404).json({ error: 'Ranking group not found' });
        const rankings = await RankingService.getRankings(req.params.id as string);
        res.json({ group, rankings });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ranking-groups/:id/rankings):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Game availability — public, shows cooldown status per tournament
router.get('/:roomId/game-availability/:tournamentId', async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        // Verify tournament belongs to this room
        const tournament = await db.get(
            'SELECT id, name, type, mode, platform_rules, eligibility_days FROM tournaments WHERE id = ? AND game_room_id = ?',
            tournamentId, roomId
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });

        // Get eligibility window from tournament
        const eligibilityDays = tournament.eligibility_days ?? 120;

        const lookbackDate = new Date();
        lookbackDate.setDate(lookbackDate.getDate() - eligibilityDays);
        const lookbackString = lookbackDate.toISOString();

        // Get all approved catalogue games filtered by tournament platform rules.
        //
        // v2.84.0 — the SQL is a PRE-filter; `passesplatformRules` below is the
        // authority. Parity with POST /pick-game and the Discord `/pick-game`
        // autocomplete, both of which gate on catalogue platforms ∪ the room's
        // game tags: a tag lives in `room_game_tags`, outside `global_games`, so
        // a game qualifying ONLY through a tag cannot be expressed in the
        // catalogue WHERE clause. Before this, such a game was missing from the
        // web Picks list even though picking it succeeded.
        //
        // The `required` clauses therefore go into `requiredFilter` (widened by
        // the room's tagged game names below, so SQL can only ever return a
        // SUPERSET of the JS answer).
        //
        // v2.102.2 (owner field report: WG-VPXS couldn't pick "Tales from the
        // Crypt") — the "long-standing quirk" of ALSO applying `excluded` in
        // SQL is GONE. It hid any game merely CARRYING an excluded platform:
        // a VPXS tournament excludes `real` (you can't submit real-machine
        // scores), so every real 19xx machine with a VPXS port — most of the
        // classics — vanished from the pick list while activate/POST accepted
        // them. ADR 0009 is now applied uniformly: `excluded` never gates
        // eligibility. The one sane half of the quirk survives in the JS gate
        // below — a game whose EVERY platform is excluded (nothing left to
        // submit from) stays hidden, via `resolveSubmittablePlatforms`.
        let rules: TournamentRules = emptyTournamentRules();
        let requiredFilter = '';
        const requiredParams: string[] = [];
        try {
            rules = parseTournamentRules(tournament);
            // v2.58.0 (ADR 0016) — exact JSON membership instead of `LIKE '%p%'`.
            //
            // `gg.platforms` is a JSON array, and raw substring matching read it
            // as one opaque string: `'%vpx%'` also matched `vpxs`/`vpxs_manual`,
            // and — the damaging one — `'%pinball_fx%'` swept in
            // `pinball_fx_classic`, `pinball_fx_midnight` and
            // `pinball_fx_classic_vr`, so an "FX only" tournament silently
            // offered FX Classic titles. `NOT LIKE` had the mirror-image defect,
            // over-excluding.
            //
            // `json_each` compares elements exactly. Each rule token is expanded
            // to the legacy id set it denotes first, so the genuine matches the
            // old pattern caught by luck (`vpx` ↔ `vpxs` — the same engine per
            // ADR 0016) are kept deliberately and NO game that qualifies today
            // stops qualifying.
            //
            // v2.60.0 (ADR 0016 P2 §2) — rules are now two axes. Each is
            // expanded through its own legacy-id map and the two `required`
            // clauses are ANDed, matching `passesplatformRules`.
            //
            // ADR 0016 catalogue phase §4 — the DEVICE axis now reads `features`
            // too. Once the fold moves availability out of `platforms`, an
            // AtGames-available VPX table says `platforms:['vpx'],
            // features:['vpxs']`, and a platforms-only clause would admit zero
            // games for the single most common production rule
            // (`required:['atgames']`, hazard H-C). Each device expands to a
            // platform token set AND a feature token set, ORed — so a pre-fold
            // row matches on the first and a folded row on the second, and the
            // gate answers the same either way. This is the SQL twin of
            // `deviceMatchesGame`; the two are pinned to each other by test.
            const membership = (column: string, tokens: string[]) => `EXISTS (
                SELECT 1 FROM json_each(gg.${column}) je
                WHERE LOWER(je.value) IN (${tokens.map(() => '?').join(',')})
            )`;
            /** One rule token → its match clause, plus the params it binds. */
            const clauseFor = (sets: Array<[string, string[]]>, params: string[]): string | null => {
                const parts: string[] = [];
                for (const [column, tokens] of sets) {
                    if (tokens.length === 0) continue;
                    parts.push(membership(column, tokens));
                    params.push(...tokens);
                }
                return parts.length > 0 ? `(${parts.join(' OR ')})` : null;
            };
            const engineSets = (v: string): Array<[string, string[]]> =>
                [['platforms', legacyPlatformsForEngine(v)]];
            const deviceSets = (v: string): Array<[string, string[]]> => {
                const t = deviceMatchTokens(v);
                return [['platforms', t.platforms], ['features', t.features]];
            };
            const addRequired = (values: string[], sets: (v: string) => Array<[string, string[]]>) => {
                if (values.length === 0) return;
                const clauses: string[] = [];
                for (const v of values) {
                    const clause = clauseFor(sets(v), requiredParams);
                    if (clause) clauses.push(clause);
                }
                if (clauses.length > 0) requiredFilter += ` AND (${clauses.join(' OR ')})`;
            };
            addRequired(rules.engines.required, engineSets);
            addRequired(rules.devices.required, deviceSets);
        } catch { /* no platform filtering */ }

        // This room's per-game tag map (name-keyed, ONE query — the same batched
        // helper the Discord autocomplete and autopick use). Feeds both the
        // eligibility union and the `room_tags` field on every row.
        const tagMap = await RoomGameTagsService.getTagMapByGameNameForRoom(roomId);
        // Stored catalogue paths → public HTTP URLs. The one helper every other
        // image-shipping read path uses (LeaderboardService, RoomScoresService,
        // DashboardService, ogMeta) — never re-derive the mapping locally.
        const { normalizeImageUrl } = await import('../../services/LeaderboardService.js');

        // Widen the candidate set by the room's tagged game names so a game that
        // qualifies only through a tag survives the SQL pre-filter and reaches
        // the JS gate. Skipped when there are no `required` clauses (everything
        // already matches) or the room has no tags.
        let candidateFilter = requiredFilter;
        const candidateParams: string[] = [...requiredParams];
        if (requiredFilter && tagMap.size > 0) {
            const taggedNames = [...tagMap.keys()];
            candidateFilter = ` AND ((1 = 1${requiredFilter}) OR LOWER(gg.name) IN (${taggedNames.map(() => '?').join(',')}))`;
            candidateParams.push(...taggedNames);
        }

        // A51.2 (v2.307.0, ADR 0053) — ONE ROW PER CATALOGUE GAME, not per
        // name. "Big Trouble in Little China" is three VPS games and "Space
        // Shuttle" two machines; the list used to collapse each name into one
        // row whose `global_game_id` was MIN(id), so a pick could only send
        // the name and the room game stayed unlinked. Each row is now judged
        // on its OWN platforms + features (which also retires the v2.144.1
        // MIN-chimera hazard outright) and carries its own id; rows sharing a
        // name get a `disambiguation` label below.
        //
        // Art: the row's own (catalogue precedence per row), else any art of
        // its name in the candidate set, as the name-collapsed list showed.
        const catalogueRows = await db.all(`
            SELECT gg.id AS global_game_id,
                   gg.name,
                   gg.type AS mode,
                   gg.manufacturer,
                   gg.year,
                   gg.platforms,
                   gg.features,
                   COALESCE(gg.local_image_path, gg.wheel_image_path, gg.image_url) AS image_url
            FROM global_games gg
            WHERE gg.status = 'approved'${candidateFilter}
            ORDER BY gg.name, gg.year, gg.id
        `, ...candidateParams);
        const artByName = new Map<string, string>();
        for (const r of catalogueRows) {
            const key = String(r.name).toLowerCase();
            if (r.image_url && !artByName.has(key)) artByName.set(key, r.image_url);
        }

        // The authoritative gate — identical to pickgame.ts's autocomplete
        // filter: tournament mode, then platform rules over catalogue ∪ room
        // tags with `features` carrying the device axis (ADR 0016 §4), then
        // the v2.102.2 no-submittable-platform hide (a game every one of
        // whose platforms is excluded can be picked but never scored — the
        // sane survivor of the retired SQL excluded-quirk above).
        const libraryGames = catalogueRows
            .map((r: any) => {
                const key = String(r.name).toLowerCase();
                const tags = tagMap.get(key) ?? [];
                const variant: QualificationVariant = {
                    mode: r.mode,
                    platforms: parsePlatformsList(r.platforms || '[]'),
                    features: parsePlatformsList(r.features || '[]'),
                };
                if (!firstQualifyingVariant([variant], tournament.mode, rules, tags, { requireSubmittable: true })) return null;
                return { ...r, image_url: r.image_url ?? artByName.get(key) ?? null };
            })
            .filter((r: any): r is NonNullable<typeof r> => r !== null);
        const { disambiguationsFor } = await import('../../services/CatalogueDisambiguation.js');
        const disambiguation = await disambiguationsFor(
            libraryGames.map((lg: any) => ({ id: lg.global_game_id, name: lg.name })),
        );

        // Get recently played games in this tournament within the lookback window
        const recentGames = await db.all(`
            SELECT g.name, g.start_date, g.end_date, g.status, g.global_game_id,
                   (SELECT s.iscored_username FROM submissions s WHERE s.game_id = g.id AND s.orphaned_at IS NULL ORDER BY s.score DESC LIMIT 1) as winner_name,
                   (SELECT s.score FROM submissions s WHERE s.game_id = g.id AND s.orphaned_at IS NULL ORDER BY s.score DESC LIMIT 1) as winner_score
            FROM games g
            WHERE g.tournament_id = ?
              AND g.start_date >= ?
              AND g.status != 'QUEUED'
            ORDER BY g.start_date DESC
        `, tournamentId, lookbackString);

        // All-time high scores (across all tournaments in this room). A8, A51.2:
        // read per room GAME with its catalogue link, so two catalogue games
        // of one name each show their own high; an unlinked game's scores
        // count for every game of its name (nothing says which it was).
        const allTimeHighs = await db.all(`
            SELECT LOWER(TRIM(g.name)) as game_key, g.global_game_id as gid,
                   s.score as high_score, s.iscored_username as high_score_player
            FROM submissions s
            JOIN games g ON g.id = s.game_id
            WHERE g.tournament_id IN (SELECT id FROM tournaments WHERE game_room_id = ?)
              AND s.orphaned_at IS NULL
              AND s.score = (
                SELECT MAX(s2.score) FROM submissions s2
                WHERE s2.game_id = g.id AND s2.orphaned_at IS NULL
              )
            GROUP BY g.id
        `, roomId) as Array<{ game_key: string; gid: string | null; high_score: number; high_score_player: string }>;

        const highFor = (key: string, globalGameId: string | null): { score: number; player: string } | undefined => {
            const pool = allTimeHighs.filter(h =>
                runCountsForGame({ name: h.game_key, status: 'COMPLETED', global_game_id: h.gid }, { name: key, globalGameId }));
            const best = pool.reduce<typeof pool[number] | undefined>((b, h) => (!b || h.high_score > b.high_score ? h : b), undefined);
            return best ? { score: best.high_score, player: best.high_score_player } : undefined;
        };

        // The most recent play of each listed game.
        //
        // The cooldown clock (`playedDate`/`status`) comes from the MOST RECENT
        // non-queued row of any status — an ACTIVE round counts. The "last
        // winner" does NOT: a round that is still running has a leader, not a
        // winner (v2.133.2 — Medieval Madness showed its current top scorer as
        // "Last winner" while the round was live), so winner fields are taken
        // from the most recent FINISHED row, and stay null until one exists.
        //
        // Which runs are this game's is `runCountsForGame` (A8), the rule
        // `isGameEligible` uses.
        type RecentInfo = { playedDate: string; endDate: string | null; status: string; winnerName: string | null; winnerScore: number | null };
        const recentFor = (key: string, globalGameId: string | null): RecentInfo | undefined => {
            const pool = recentGames.filter((g: any) => runCountsForGame(g, { name: key, globalGameId }));
            const latest = pool[0];
            if (!latest) return undefined;
            // Rows arrive newest-first: the first finished run supplies the
            // winner a live row can't have (v2.133.2).
            const finished = pool.find((g: any) => (g.status === 'COMPLETED' || g.status === 'ARCHIVED') && g.winner_name != null);
            return {
                playedDate: latest.start_date,
                endDate: latest.end_date,
                status: latest.status,
                winnerName: finished?.winner_name ?? null,
                winnerScore: finished?.winner_score ?? null,
            };
        };

        // C2 - how many registered players own each table (a count, never
        // names). ONE batched read over the listed catalogue ids.
        const { PlayerTablesService } = await import('../../services/PlayerTablesService.js');
        const ownerCounts = await PlayerTablesService.ownerCounts(
            libraryGames.map((lg: any) => lg.global_game_id).filter((id: unknown): id is string => typeof id === 'string' && id !== ''),
        );

        // A14.1 - the per-rater headline rating for every listed game, ONE
        // bulk read (the same one the room Game Library page uses), by
        // catalogue id, so two games of one name keep their own (C23.4.2).
        const { games: ratingByGame } = await RatingService.getAllRatings(roomId);

        // Build availability list
        const now = new Date();
        const availability = libraryGames.map((lg: any) => {
            const key = lg.name.toLowerCase();
            const recent = recentFor(key, lg.global_game_id ?? null);

            const highScore = highFor(key, lg.global_game_id ?? null);

            // Catalogue metadata + this room's tags, so the Picks page can
            // render tag chips, filter/search entirely client-side, and open a
            // GameQuickView (which needs the catalogue id and its art). Purely
            // additive — every pre-existing field keeps its name and meaning.
            const meta = {
                global_game_id: lg.global_game_id,
                // A51.2: "Original 2022, Balutito and team" when another row
                // of this list shares the name; null otherwise.
                disambiguation: disambiguation.get(lg.global_game_id) ?? null,
                image_url: normalizeImageUrl(lg.image_url),
                manufacturer: lg.manufacturer ?? null,
                year: lg.year ?? null,
                platforms: parsePlatformsList(lg.platforms || '[]'),
                features: parsePlatformsList(lg.features || '[]'),
                room_tags: tagMap.get(key) ?? [],
                owner_count: lg.global_game_id ? (ownerCounts[lg.global_game_id] ?? 0) : 0,
                avg_rating: ratingByGame[lg.global_game_id]?.avg_rating ?? 0,
                rating_count: ratingByGame[lg.global_game_id]?.rating_count ?? 0,
            };

            if (recent) {
                // Shared arithmetic (v2.126.0) with the pick-rejection and
                // held-queue-row copy. The last-played dates are already
                // resolved in ONE batched query above, so this stays pure —
                // calling the per-game query form here would be N queries.
                const daysUntilAvailable = cooldownDaysFromLastPlayed(
                    recent.playedDate, eligibilityDays, { minDays: 0, now: now.getTime() },
                );

                return {
                    name: lg.name,
                    available: daysUntilAvailable <= 0,
                    daysUntilAvailable,
                    lastPlayedDate: recent.playedDate,
                    lastEndDate: recent.endDate,
                    lastStatus: recent.status,
                    winnerName: recent.winnerName,
                    winnerScore: recent.winnerScore,
                    allTimeHigh: highScore?.score ?? null,
                    allTimeHighPlayer: highScore?.player ?? null,
                    ...meta,
                };
            }

            return {
                name: lg.name,
                available: true,
                daysUntilAvailable: 0,
                lastPlayedDate: null,
                lastEndDate: null,
                lastStatus: null,
                winnerName: null,
                winnerScore: null,
                allTimeHigh: highScore?.score ?? null,
                allTimeHighPlayer: highScore?.player ?? null,
                ...meta,
            };
        });

        res.json({
            tournament: { id: tournament.id, name: tournament.name, type: tournament.type, mode: tournament.mode },
            eligibilityDays,
            games: availability,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game-availability/:tournamentId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Pick status — returns pending picks and queued games for the logged-in Discord user
router.get('/:roomId/pick-status', requireLinkedUser, async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const discordId = req.user!.discordId!;

        // Unfulfilled win picks (placeholder name). LEFT JOIN to the won game
        // so the FE can render which slot each pending pick is for — one user
        // can hold multiple pending picks per tournament when winning multiple
        // slots in a single maintenance run (e.g. WG-VPXS max=2).
        //
        // v2.77.0 — the tournament filters mirror PickAlertService exactly
        // (`is_active = 1` + the winner_picks gate, NULL = enabled per
        // PickAwardGate's legacy default). Pre-fix this query had neither, so a
        // placeholder left behind by an archived or gate-off tournament
        // rendered an "Awaiting your pick" banner with no badge and no way to
        // act on it — the modal can only target tournaments that still rotate.
        // Badge and page must agree by construction.
        const pendingPickRows = await db.all(`
            SELECT g.id as pick_slot_id, g.tournament_id, t.name as tournament_name,
                   g.picker_type, g.picker_designated_at,
                   g.won_game_id, COALESCE(won.display_name, won.name) as won_game_name,
                   t.winner_pick_window_min, t.runnerup_pick_window_min
            FROM games g
            JOIN tournaments t ON g.tournament_id = t.id
            LEFT JOIN games won ON won.id = g.won_game_id
            WHERE t.game_room_id = ? AND g.status = 'QUEUED'
              AND g.name = '[Pending Pick]' AND g.picker_discord_id = ?
              AND t.is_active = 1
              AND (t.winner_picks IS NULL OR t.winner_picks != 0)
            ORDER BY g.picker_designated_at ASC, g.rowid ASC
        `, roomId, discordId);
        // A51.2: `pick_deadline`, when the turn passes on: the designation time
        // plus the window `TimeoutManager` enforces for this picker type (the
        // same `computePickDeadline` the pick prompts count down to). Null when
        // the slot has no designation time or no timed picker type.
        const { computePickDeadline, windowMinForPicker } = await import('../../utils/pickWindow.js');
        const pendingPicks = pendingPickRows.map(({ winner_pick_window_min, runnerup_pick_window_min, ...p }: any) => ({
            ...p,
            pick_deadline: p.picker_designated_at && (p.picker_type === 'WINNER' || p.picker_type === 'RUNNER_UP')
                ? computePickDeadline(p.picker_designated_at, windowMinForPicker(p.picker_type, {
                    winnerWindowMin: winner_pick_window_min, runnerUpWindowMin: runnerup_pick_window_min,
                })).toISOString()
                : null,
        }));

        // Named queued games picked by this user.
        //
        // v2.126.0 — ordered by the SHARED queue contract (held picks first),
        // so the list the player reads is the list the engine will consume.
        // `held` + `daysUntilAvailable` let the page say WHY a row sits at the
        // top; days are resolved only for held rows (see getPlayerQueue).
        const queuedRows = await db.all(`
            SELECT g.id, g.name as game_name, g.tournament_id, t.name as tournament_name,
                   g.queue_order, g.queue_held_at, g.global_game_id, g.picked_vps_table_id
            FROM games g
            JOIN tournaments t ON g.tournament_id = t.id
            WHERE t.game_room_id = ? AND g.status = 'QUEUED'
              AND g.name != '[Pending Pick]' AND g.picker_discord_id = ?
            ORDER BY ${queueOrderSql('g')}
        `, roomId, discordId);
        const queuedGames = await withHoldFacts(queuedRows as Array<any>, discordId);

        // Also get tournaments for this room so the UI knows what's available.
        // v2.143.0 — `nextRotationAt` (ISO string or null) is the F1 selector's
        // "rotates <when>" subtitle: the tournament's own maintenance cron
        // evaluated in its own timezone, same parsing `calloutActions.ts`'s
        // `time_left` action uses. A cadence with no cron (Live Events) or a
        // malformed one yields null, never a throw — a room's worth of
        // tournaments is cheap enough to compute inline.
        const tournamentRows = await db.all(
            'SELECT id, name, type, mode, max_active_games, platform_rules, cadence, poll_picks, cooldown_overrides_enabled FROM tournaments WHERE game_room_id = ? AND is_active = 1 ORDER BY display_order',
            roomId
        );
        // Room default timezone: a cadence without its own zone falls back to
        // the room's ROOM_TIMEZONE before BOT_TIMEZONE (one lookup per request).
        const pickStatusRoomTz = await roomTimezone(roomId);
        const tournaments = await Promise.all(tournamentRows.map(async (t: any) => ({
            id: t.id,
            name: t.name,
            type: t.type,
            mode: t.mode,
            max_active_games: t.max_active_games,
            platform_rules: t.platform_rules,
            poll_picks: !!t.poll_picks,
            // A6: players may ask an admin to allow a table in cooldown once.
            cooldown_overrides_enabled: !!t.cooldown_overrides_enabled,
            // A30: the same sentence Discord /view-queue shows (one source).
            poll_status_line: t.poll_picks ? await pollPickedStatusLine(t.id) : null,
            nextRotationAt: nextRotationIso(t.cadence, undefined, pickStatusRoomTz),
        })));

        // Pick-award gate state (plan §5) — room-scoped, controls UI enablement.
        // v2.56.0: resolves as "any tournament in this room has winner-picks on".
        const { PickAwardGate } = await import('../../services/PickAwardGate.js');
        const pickAwardEnabled = await PickAwardGate.isEnabled(roomId);

        res.json({ pendingPicks, queuedGames, tournaments, pickAwardEnabled, queueMax: PICK_QUEUE_MAX });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/pick-status):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Picks nav-badge probe — "does this player need to do something about picks?"
 *
 * Deliberately a sibling of /pick-status rather than more keys on it. The nav
 * calls this on EVERY room-page navigation for every signed-in viewer, while
 * /pick-status is a page payload (full pending/queued/tournament lists) fetched
 * once when the Picks page mounts. Keeping them apart means the nav ships only
 * counts, gets its own tighter rate limit, and can't be made expensive by
 * growth in the Picks page's payload.
 */
// Limiter sits AFTER requireLinkedUser so it can key on req.user.discordId
// (same requirement as globalSubmitLimiter). Unauthenticated floods are
// short-circuited by the 401 ahead of it and still covered by generalLimiter.
router.get('/:roomId/pick-alerts', requireLinkedUser, pickAlertsLimiter, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const discordId = req.user!.discordId!;
        const { PickAlertService } = await import('../../services/PickAlertService.js');
        const alerts = await PickAlertService.getAlerts(roomId, discordId);
        res.json(alerts);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/pick-alerts):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Pick/queue a game — requires Discord login
router.post('/:roomId/pick-game', pickLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(PickGameSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const discordId = req.user!.discordId!;
        const { tournamentId, gameName, globalGameId, vpsTableId, onCooldown } = validationResult.data;

        // Steps 1-6 — tournament resolution + is_active, the pick-award gate,
        // catalogue lookup, mode match, platform rules, cooldown and the
        // max-5 queue cap — moved into `PickQueueService` (v2.121.0) so the
        // admin queue-on-behalf endpoint and the `/nominate-picker queue`
        // slash subcommand run this exact gate rather than a copy of it.
        // Statuses and copy are byte-identical to the inline version; the
        // duplicate-in-queue guard stays OFF here because this route never
        // had one.
        if (await refuseNonMemberWrite(req, res, roomId)) return;
        // Pick by poll: the poll is the only queue writer (409 POLL_PICKED).
        const pollRefusal = await pollPickedRefusal(tournamentId);
        if (pollRefusal) return res.status(409).json({ error: pollRefusal, code: 'POLL_PICKED' });

        // A51.2: `globalGameId` / `vpsTableId` name the exact catalogue game
        // and table; checked in the same pipeline, stored on the room game.
        const eligibility = await checkPickQueueEligibility({
            roomId, tournamentId, gameName, forUserId: discordId, globalGameId, vpsTableId,
        });
        const { RoomMembershipService } = await import('../../services/RoomMembershipService.js');
        if (!eligibility.ok && eligibility.reason === 'COOLDOWN') {
            // A6. The same answers Discord gives (`discord/cooldownOverrideButtons.ts`).
            const outcome = await pickInCooldown({
                roomId, tournamentId, gameName, forUserId: discordId, globalGameId, vpsTableId, onCooldown, refusal: eligibility,
            });
            if (outcome.kind === 'refused') {
                return res.status(outcome.status).json({
                    error: outcome.message, code: outcome.code, daysLeft: outcome.daysLeft, canAsk: outcome.canAsk,
                });
            }
            await RoomMembershipService.addMember(discordId, roomId, 'submission');
            if (outcome.kind === 'activated') {
                return res.json({ status: 'activated', gameName: outcome.gameName, tournamentName: outcome.tournamentName });
            }
            logInfo(`Web pick (waiting for cooldown): ${req.user!.username} queued ${outcome.gameName} for ${outcome.tournamentName}`);
            return res.json({
                status: outcome.daysLeft === null ? 'queued' : 'waiting', gameName: outcome.gameName, tournamentName: outcome.tournamentName,
                daysLeft: outcome.daysLeft, asked: outcome.asked, askError: outcome.askError,
            });
        }
        if (!eligibility.ok) return res.status(eligibility.status).json({ error: eligibility.message });

        const { tournament, styleId, gameName: resolvedName } = eligibility;
        const chosen = { globalGameId: eligibility.globalGameId, vpsTableId: eligibility.vpsTableId };
        const engine = TournamentEngine.getInstance();

        // 6a. Sprint 6.5: a successful pick action establishes room membership.
        await RoomMembershipService.addMember(discordId, roomId, 'submission');

        // 7. Check for pending pick slot (user won and has picking rights)
        const pendingPick = await db.get(
            `SELECT id, won_game_id FROM games WHERE tournament_id = ? AND status = 'QUEUED' AND name = '[Pending Pick]' AND picker_discord_id = ?`,
            tournamentId, discordId
        );

        const maxSlots = tournament.max_active_games ?? 1;
        const activeGames = await engine.getActiveGames(tournamentId);
        // 2026-08-27 incident: another player's live pick window RESERVES its
        // slot — without counting it, any player who picked during the window
        // activated straight into the reserved slot. The invoker's OWN
        // placeholder is excluded: fulfilling your own win pick is what the
        // reservation is for.
        const reservedByOthers = await engine.countPendingPickSlots(tournamentId, discordId);
        const hasOpenSlot = activeGames.length + reservedByOthers < maxSlots;

        // v2.103.0 duplicate-activation guard — mirrors the Discord
        // /pick-game check exactly (UAT incident: same game picked twice in
        // 5 minutes → twin ACTIVE rows + twin iScored boards). Rejecting
        // before any side effect preserves the player's pick rights.
        const activeTwin = await findActiveTwin(tournamentId, resolvedName);
        if (activeTwin) {
            return res.status(409).json({ error: `"${resolvedName}" is already running in ${tournament.name} — pick a different game.`, code: 'ALREADY_ACTIVE' });
        }

        if (pendingPick) {
            // User has a win pick — fulfil it
            if (hasOpenSlot) {
                // Activate immediately; the iScored board (when enabled) is
                // built after the response (F10, see the admin activate route).
                const { GameRoomSettingsService: GRS } = await import('../../services/GameRoomSettingsService.js');
                const iscoredEnabled = (await GRS.get(roomId, 'ISCORED_ENABLED')) !== 'false';
                const hasCredentials = iscoredEnabled && !!(process.env.ISCORED_USERNAME && process.env.ISCORED_PASSWORD);
                let credsForPick: IScoredCreds | null = null;
                if (hasCredentials) {
                    const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
                    credsForPick = await getIScoredCredsForRoom(roomId);
                }

                // Delete the pending pick placeholder and activate the real game
                await db.run('DELETE FROM games WHERE id = ?', pendingPick.id);
                await RotationAuditService.log({
                    gameRoomId: roomId,
                    tournamentId,
                    tournamentName: tournament.name,
                    eventType: 'placeholder_deleted',
                    actor: `player:${discordId}`,
                    gameId: pendingPick.id,
                    gameName: '[Pending Pick]',
                    details: { reason: 'repurposed', picker: discordId, pickedGame: resolvedName },
                });
                const activated = await engine.activateGame(tournamentId, resolvedName, styleId, undefined, false, {
                    actor: `player:${discordId}`,
                    source: 'web_pick',
                    queueOwner: discordId,
                }, { chosen });

                // Build, link, then reorder this room's lineup; never throws.
                if (credsForPick) {
                    void createIScoredBoardAfterActivation({
                        roomId,
                        tournamentId,
                        tournamentType: tournament.type,
                        gameId: activated.id,
                        gameName: resolvedName,
                        styleId,
                        creds: credsForPick,
                    });
                }

                // v2.155.7 — announce to the tournament channel. Until now a
                // win pick fulfilled from the WEB was the one activation path
                // that posted nothing (rtx_pinball Daily Grind, 2026-09-07:
                // PeteG picked Dr. Dude eleven minutes into his window and
                // the channel never heard). Fire-and-forget, after the write.
                trackBackground(engine.announceGameActivated({
                    tournamentId,
                    gameName: resolvedName,
                    pickerId: discordId,
                    pickerLabel: req.user!.username,
                    wonGameId: pendingPick.won_game_id ?? null,
                    gameId: activated.id,
                }).catch(err => logWarn('Failed to announce web pick activation:', err)));

                logInfo(`Web pick (activated): ${req.user!.username} picked ${resolvedName} for ${tournament.name}`);
                return res.json({ status: 'activated', gameName: resolvedName, tournamentName: tournament.name, ...chosen });
            } else {
                // All slots full — repurpose the placeholder into the chosen
                // game (queue_order stays NULL, so it activates first at the
                // next rotation). The pick-window fields are CLEARED: the pick
                // is fulfilled, and a row that keeps picker_designated_at
                // stays inside TimeoutManager's sweep — reminders kept firing
                // and expiry would overwrite the chosen game (2026-08-27).
                await db.run(
                    `UPDATE games SET name = ?, style_id = ?, picker_type = NULL, picker_designated_at = NULL, reminder_count = 0,
                            picked_vps_table_id = ? WHERE id = ?`,
                    resolvedName, styleId || null, chosen.vpsTableId, pendingPick.id
                );
                const { rememberCatalogueEntry } = await import('../../services/CatalogueEntryResolver.js');
                await rememberCatalogueEntry(pendingPick.id, chosen);

                logInfo(`Web pick (queued, slots full): ${req.user!.username} picked ${resolvedName} for ${tournament.name}`);
                return res.json({ status: 'queued', gameName: resolvedName, tournamentName: tournament.name, ...chosen });
            }
        } else {
            // No pending pick — queue the game for next time
            await engine.queueGame(tournamentId, resolvedName, styleId, undefined, discordId, chosen);

            logInfo(`Web pick (queued): ${req.user!.username} queued ${resolvedName} for ${tournament.name}`);
            return res.json({ status: 'queued', gameName: resolvedName, tournamentName: tournament.name, ...chosen });
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/pick-game):', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Internal Server Error' });
    }
});

// A6: ask the room's admins to let a queued game in cooldown play once.
router.post('/:roomId/queue/:gameId/ask-exception', pickLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    const { CooldownOverrideService, CooldownOverrideError } = await import('../../services/CooldownOverrideService.js');
    try {
        const roomId = req.params.roomId as string;
        if (await refuseNonMemberWrite(req, res, roomId)) return;
        await CooldownOverrideService.request({ gameId: req.params.gameId as string, userId: req.user!.discordId!, roomId });
        res.json({ success: true });
    } catch (error) {
        if (error instanceof CooldownOverrideError) return res.status(error.httpStatus).json({ error: error.message, code: error.code });
        logError('API Error (POST rooms/:roomId/queue/:gameId/ask-exception):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Delete a queued game — requires Discord login + ownership
router.delete('/:roomId/queue/:gameId', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const discordId = req.user!.discordId!;

        const game = await db.get(
            `SELECT g.id, g.picker_discord_id, g.tournament_id, t.game_room_id
             FROM games g JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ? AND g.status = 'QUEUED' AND g.name != '[Pending Pick]'`,
            gameId
        );
        if (!game) return res.status(404).json({ error: 'Queued game not found' });
        if (game.game_room_id !== roomId) return res.status(403).json({ error: 'Game does not belong to this room' });
        if (game.picker_discord_id !== discordId) return res.status(403).json({ error: 'You can only remove your own queued games' });

        // v2.126.0 — delete + renumber in ONE transaction. Pre-fix the delete
        // left a hole (1,3,4) and the next add allocated from MAX+1, so a
        // player's stored positions drifted further from the 1..N the UI shows
        // on every edit.
        await db.exec('BEGIN TRANSACTION');
        try {
            await db.run('DELETE FROM games WHERE id = ?', gameId);
            await compactQueue(game.tournament_id, discordId);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK').catch(() => {});
            throw err;
        }
        logInfo(`Queue delete: ${req.user!.username} removed queued game ${gameId}`);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/queue/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Reorder queued games — requires Discord login + ownership
router.put('/:roomId/queue/reorder', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(ReorderQueueSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const discordId = req.user!.discordId!;
        const { gameIds } = validationResult.data;

        // Verify all games belong to this user in this room.
        //
        // v2.126.0 — HELD rows are verified but not renumbered. A hold means
        // "the engine reached this pick, it was in cooldown, and it now waits
        // at the front until it clears"; its position is governed by the hold,
        // not by `queue_order`, and the FE disables its move buttons. Applying
        // the payload's index to it would silently rewrite a sequence the
        // player cannot actually see or control.
        const touchedTournaments = new Set<string>();
        const reorderable: string[] = [];
        for (const gameId of gameIds) {
            const game = await db.get(
                `SELECT g.id, g.picker_discord_id, g.tournament_id, g.queue_held_at, t.game_room_id
                 FROM games g JOIN tournaments t ON g.tournament_id = t.id
                 WHERE g.id = ? AND g.status = 'QUEUED' AND g.name != '[Pending Pick]'`,
                gameId
            );
            if (!game || game.game_room_id !== roomId || game.picker_discord_id !== discordId) {
                return res.status(403).json({ error: 'Invalid game in reorder list' });
            }
            touchedTournaments.add(game.tournament_id);
            if (!game.queue_held_at) reorderable.push(gameId);
        }

        // Renumber 1..N inside THIS PLAYER's queue for each affected tournament.
        // queue_order is player-scoped (TournamentEngine.queueGame, migration
        // 150), so writing 1..N here no longer collides with other players —
        // that mismatch is what corrupted prod ordering before 2026-08-17.
        //
        // Any of the player's own queued games in a touched tournament that the
        // payload did NOT mention are appended after the supplied ones, keeping
        // their relative order. Without this a partial payload would reuse
        // positions the omitted rows still hold, re-creating duplicates inside
        // the player's own queue.
        await db.exec('BEGIN TRANSACTION');
        try {
            for (let i = 0; i < reorderable.length; i++) {
                await db.run('UPDATE games SET queue_order = ? WHERE id = ?', i + 1, reorderable[i]);
            }
            for (const tournamentId of touchedTournaments) {
                const leftovers = await db.all(
                    `SELECT id FROM games
                     WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
                       AND picker_discord_id = ? AND queue_held_at IS NULL
                       AND id NOT IN (${gameIds.map(() => '?').join(',')})
                     ORDER BY queue_order ASC, rowid ASC`,
                    tournamentId, discordId, ...gameIds
                );
                let next = reorderable.length + 1;
                for (const row of leftovers) {
                    await db.run('UPDATE games SET queue_order = ? WHERE id = ?', next++, row.id);
                }
            }
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK').catch(() => {});
            throw err;
        }

        logInfo(`Queue reorder: ${req.user!.username} reordered ${reorderable.length} queued games (${gameIds.length - reorderable.length} on hold, left in place)`);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/queue/reorder):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Next-win disposition (ROADMAP, locked 2026-08-09) — the Picks page's
// "If I win next…" control. Self-service only (admin on-behalf lives at
// /:roomId/admin/tournaments/:tournamentId/pick-disposition below); every
// route here validates the tournament belongs to this room before touching
// PickDispositionService.
router.get('/:roomId/tournaments/:tournamentId/pick-disposition', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const discordId = req.user!.discordId!;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { PickDispositionService } = await import('../../services/PickDispositionService.js');
        const disposition = await PickDispositionService.get(tournamentId, discordId);
        const nomineeId = disposition?.nominee_discord_id ?? null;
        const { resolveUserLabels } = await import('../../services/PlayerProfileResolver.js');
        const nomineeDisplayName = nomineeId ? (await resolveUserLabels([nomineeId]))[nomineeId] : undefined;
        res.json({ disposition: disposition ? { disposition: disposition.disposition, nomineeDiscordId: nomineeId, ...(nomineeDisplayName ? { nomineeDisplayName } : {}) } : null });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/tournaments/:tournamentId/pick-disposition):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/:roomId/tournaments/:tournamentId/pick-disposition', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(SetPickDispositionSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const discordId = req.user!.discordId!;
        const { disposition, nomineeDiscordId } = validationResult.data;

        const tournament = await db.get(
            'SELECT id, game_room_id FROM tournaments WHERE id = ? AND game_room_id = ? AND is_active = 1',
            tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { PickAwardGate, PICK_AWARD_DISABLED_REPLY } = await import('../../services/PickAwardGate.js');
        if (!(await PickAwardGate.isEnabled(roomId, tournamentId))) {
            return res.status(403).json({ error: PICK_AWARD_DISABLED_REPLY });
        }

        if (disposition === 'nominate' && !nomineeDiscordId) {
            return res.status(400).json({ error: 'nomineeDiscordId is required for a nominate disposition' });
        }

        let nomineeId = nomineeDiscordId ?? null;
        let nomineeDisplayName: string | null = null;
        if (disposition === 'nominate' && nomineeId) {
            const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
            if (!/^\d{5,25}$/.test(nomineeId)) {
                // Typed username / @handle (field report 2026-08-10: the FE
                // caption says "@mention" but only a numeric ID or a literal
                // <@id> string got through) — resolve against the room's
                // linked guild, same resolver the admin add-by-name and
                // friends paths use. A hit proves guild membership, so the
                // best-effort probe below is redundant on this branch. This
                // check is a HARD gate (unlike the probe): storing an
                // unresolved name would DM/mention nobody at rotation.
                const { resolveDiscordMember } = await import('../../utils/discord.js');
                const member = guildId ? await resolveDiscordMember(nomineeId, guildId) : null;
                if (!member) {
                    return res.status(400).json({ error: `Couldn't find a Discord member matching "${nomineeId}" in this room's server. Check the spelling, or paste their numeric Discord ID.` });
                }
                nomineeId = member.id;
                nomineeDisplayName = member.displayName;
            } else {
                // Best-effort guild-membership check — uncertainty degrades to
                // allowing the set (design: never block on "we couldn't tell").
                try {
                    if (guildId) {
                        const { getDiscordClient } = await import('../../discord/DiscordClient.js');
                        const client = getDiscordClient();
                        if (client?.isReady()) {
                            const isMember = await client.isMemberOfGuild(guildId, nomineeId);
                            if (!isMember) {
                                return res.status(400).json({ error: 'That user is not a member of this server, so they cannot be nominated.' });
                            }
                        }
                    }
                } catch { /* uncertain — allow the set */ }
            }
        }

        const { PickDispositionService, SelfNominationError } = await import('../../services/PickDispositionService.js');
        try {
            const row = await PickDispositionService.set(tournamentId, discordId, disposition, nomineeId);
            res.json({ disposition: { disposition: row.disposition, nomineeDiscordId: row.nominee_discord_id, ...(nomineeDisplayName ? { nomineeDisplayName } : {}) } });
        } catch (err) {
            if (err instanceof SelfNominationError) {
                return res.status(400).json({ error: err.message, code: 'SELF_NOMINATION' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/tournaments/:tournamentId/pick-disposition):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/tournaments/:tournamentId/pick-disposition', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const discordId = req.user!.discordId!;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { PickDispositionService } = await import('../../services/PickDispositionService.js');
        await PickDispositionService.clear(tournamentId, discordId);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/tournaments/:tournamentId/pick-disposition):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Guild-member search typeahead (nominee field, v2.99.0) — powers the Picks
// page's "Give my pick to…" free-text input with Discord-style live
// suggestions as the player types. Self-service only (mirrors the
// self-service pick-disposition routes above, not the admin on-behalf
// variant below). A typeahead must never surface a 500 — any failure
// degrades to an empty suggestion list so the paste-an-ID/exact-name
// fallback (still resolved server-side on Save) keeps working.
router.get('/:roomId/guild-members/search', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const raw = (req.query.q as string) || '';
        const q = raw.trim().replace(/^@/, '');
        if (q.length < 2) return res.json({ members: [] });

        const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
        if (!guildId) return res.json({ members: [] });

        const { searchGuildMembers } = await import('../../services/DiscordNicknameResolver.js');
        const members = await searchGuildMembers(guildId, q);
        res.json({ members });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/guild-members/search):', error);
        res.json({ members: [] });
    }
});

// Admin on-behalf variant ("winner said it in chat") — mirrors /pick-game's
// forfeit/pass-pick disposition semantics via the Discord /nominate-picker
// set/clear subcommands. Audit-logged explicitly per repo doctrine
// (auditMiddleware does not fire on router routes).
// ═══════════════════════════════════════════════════════════════════
// Style Profiles (style-system revamp P2)
//
// Profiles belong to the ADMIN, not the room, so they follow a person across
// every room they run. The routes are still room-scoped and behind
// requireRoomAccess, because every one of them either reads FROM or writes TO
// a specific room — an admin must not be able to snapshot or restyle a room
// they have no access to just because the profile is theirs.
// ═══════════════════════════════════════════════════════════════════

/**
 * A stable owner id across both room-admin login shapes. A room admin is
 * either an identity login (`discordId`, which covers Google via the
 * namespaced id) or a per-room local admin account (`localAdminId`). The
 * `local:` prefix keeps the two id spaces from ever colliding.
 */
function styleProfileOwnerId(user: TokenPayload): string | null {
    if (user.discordId) return user.discordId;
    if (user.localAdminId) return `local:${user.localAdminId}`;
    return null;
}

router.get('/:roomId/admin/style-profiles', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });
        const { StyleProfileService } = await import('../../services/StyleProfileService.js');

        const [profiles, current] = await Promise.all([
            StyleProfileService.listForOwner(ownerId),
            StyleProfileService.snapshotRoom(req.params.roomId as string),
        ]);
        // `current` lets the UI show which profile (if any) this room already
        // matches without a second round trip.
        res.json({ profiles, current });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/style-profiles):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/style-profiles', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });

        const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        if (!name) return res.status(400).json({ error: 'A profile name is required' });
        if (name.length > 60) return res.status(400).json({ error: 'Profile name is too long (max 60)' });

        const { StyleProfileService, StyleProfileNameConflictError } = await import('../../services/StyleProfileService.js');
        const settings = await StyleProfileService.snapshotRoom(req.params.roomId as string);
        try {
            const profile = await StyleProfileService.create(ownerId, name, settings);
            res.status(201).json({ profile });
        } catch (err) {
            if (err instanceof StyleProfileNameConflictError) {
                return res.status(409).json({ error: err.message, code: 'NAME_CONFLICT' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/style-profiles):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Rename, and/or re-capture from this room ("update profile from this room"). */
router.put('/:roomId/admin/style-profiles/:id', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });

        const { StyleProfileService, StyleProfileNameConflictError } = await import('../../services/StyleProfileService.js');
        const patch: { name?: string; settings?: Record<string, string> } = {};
        if (typeof req.body?.name === 'string') {
            const name = req.body.name.trim();
            if (!name) return res.status(400).json({ error: 'A profile name is required' });
            if (name.length > 60) return res.status(400).json({ error: 'Profile name is too long (max 60)' });
            patch.name = name;
        }
        if (req.body?.recaptureFromRoom === true) {
            patch.settings = await StyleProfileService.snapshotRoom(req.params.roomId as string);
        }

        try {
            const profile = await StyleProfileService.update(ownerId, req.params.id as string, patch);
            if (!profile) return res.status(404).json({ error: 'Style profile not found' });
            res.json({ profile });
        } catch (err) {
            if (err instanceof StyleProfileNameConflictError) {
                return res.status(409).json({ error: err.message, code: 'NAME_CONFLICT' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/style-profiles/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/style-profiles/:id/apply', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });
        const roomId = req.params.roomId as string;

        const { StyleProfileService } = await import('../../services/StyleProfileService.js');
        const profile = await StyleProfileService.getForOwner(ownerId, req.params.id as string);
        if (!profile) return res.status(404).json({ error: 'Style profile not found' });

        const applied = await StyleProfileService.applyToRoom(roomId, profile);

        // Appearance is cached per room, and a profile can change the card
        // style, score depth and rankings treatment in a single write — so the
        // leaderboards must be rebuilt rather than served from the pre-apply
        // blobs.
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidateAll();

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'style_profile.apply',
            target_type: 'game_room',
            target_id: roomId,
            details: JSON.stringify({ profileId: profile.id, profileName: profile.name, keys: applied }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        // Applying a profile IS a settings write — same live-apply broadcast
        // as POST /:roomId/settings, same fire-and-forget posture.
        try {
            const { emitSettingsUpdated } = await import('../websocket.js');
            emitSettingsUpdated(roomId);
        } catch { /* socket optional */ }

        res.json({ applied });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/style-profiles/:id/apply):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** "Default for all my rooms". Send `{ isDefault: false }` to clear it. */
router.put('/:roomId/admin/style-profiles/:id/default', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });

        const { StyleProfileService } = await import('../../services/StyleProfileService.js');
        const profile = await StyleProfileService.getForOwner(ownerId, req.params.id as string);
        if (!profile) return res.status(404).json({ error: 'Style profile not found' });

        const makeDefault = req.body?.isDefault !== false;
        await StyleProfileService.setDefault(ownerId, makeDefault ? profile.id : null);
        res.json({ profile: await StyleProfileService.getForOwner(ownerId, profile.id) });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/style-profiles/:id/default):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/admin/style-profiles/:id', requireAuth, requireRoomAccess('roomId'), asLinkedAccount, async (req, res) => {
    try {
        const ownerId = styleProfileOwnerId(req.user!);
        if (!ownerId) return res.status(403).json({ error: 'This login cannot own style profiles' });

        const { StyleProfileService } = await import('../../services/StyleProfileService.js');
        const removed = await StyleProfileService.delete(ownerId, req.params.id as string);
        if (!removed) return res.status(404).json({ error: 'Style profile not found' });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/style-profiles/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Read one player's stored disposition, admin-side. The self-service GET
// above answers only for the caller; the admin on-behalf PUT/DELETE shipped
// without a read partner, which is why the web UI for them could not exist
// until now (v2.121.0).
router.get('/:roomId/admin/tournaments/:tournamentId/pick-disposition/:forUserId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const forUserId = req.params.forUserId as string;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { PickDispositionService } = await import('../../services/PickDispositionService.js');
        const row = await PickDispositionService.get(tournamentId, forUserId);
        res.json({ disposition: row ? { disposition: row.disposition, nomineeDiscordId: row.nominee_discord_id } : null });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/tournaments/:tournamentId/pick-disposition/:forUserId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/:roomId/admin/tournaments/:tournamentId/pick-disposition', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AdminSetPickDispositionSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const { disposition, nomineeDiscordId, forUserId } = validationResult.data;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        if (disposition === 'nominate' && !nomineeDiscordId) {
            return res.status(400).json({ error: 'nomineeDiscordId is required for a nominate disposition' });
        }

        const { PickDispositionService, SelfNominationError } = await import('../../services/PickDispositionService.js');
        try {
            const row = await PickDispositionService.set(tournamentId, forUserId, disposition, nomineeDiscordId ?? null);

            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'pick_disposition.set',
                target_type: 'tournament',
                target_id: tournamentId,
                details: JSON.stringify({ roomId, forUserId, disposition, nomineeDiscordId: nomineeDiscordId ?? null }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            res.json({ disposition: { disposition: row.disposition, nomineeDiscordId: row.nominee_discord_id } });
        } catch (err) {
            if (err instanceof SelfNominationError) {
                return res.status(400).json({ error: err.message, code: 'SELF_NOMINATION' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/tournaments/:tournamentId/pick-disposition):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/admin/tournaments/:tournamentId/pick-disposition/:forUserId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const forUserId = req.params.forUserId as string;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { PickDispositionService } = await import('../../services/PickDispositionService.js');
        await PickDispositionService.clear(tournamentId, forUserId);

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'pick_disposition.clear',
            target_type: 'tournament',
            target_id: tournamentId,
            details: JSON.stringify({ roomId, forUserId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/tournaments/:tournamentId/pick-disposition/:forUserId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Admin queue-on-behalf (v2.121.0) ---
//
// Owner ask (2026-08-20): "I won't be around to pick but I want Medieval
// Madness if I win" — an admin relays that into the player's own queue. The
// on-behalf twin of the player's `POST /:roomId/pick-game` queue branch, and
// the sibling of the pick-disposition on-behalf routes above.
//
// It always QUEUES: no placeholder fulfilment, no immediate activation, no
// iScored creation. An absent player's stated preference is "if I win", which
// is exactly what a queue row means; activating on their behalf would start a
// round nobody asked for. `PickQueueService` runs the identical eligibility
// pipeline the player path runs (mode, platform rules, cooldown, max-5 cap)
// plus a duplicate guard, so an admin can never put a row in a queue the
// player couldn't have put there themselves.
router.post('/:roomId/admin/tournaments/:tournamentId/queue', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AdminQueueOnBehalfSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const { forUserId, gameName, globalGameId, vpsTableId, onCooldown } = validationResult.data;

        const { CooldownOverrideService, CooldownOverrideError } = await import('../../services/CooldownOverrideService.js');
        const result = await queueGameOnBehalf({
            roomId, tournamentId, gameName, forUserId, globalGameId, vpsTableId, waitForCooldown: !!onCooldown,
        });
        if (!result.ok) {
            return res.status(result.status).json({
                error: result.message, code: result.reason,
                // A6: what the panel can offer instead.
                ...(result.reason === 'COOLDOWN'
                    ? { daysLeft: result.daysLeft, canAllow: await CooldownOverrideService.isOnFor(tournamentId) } : {}),
            });
        }

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'pick.queue_on_behalf',
            target_type: 'tournament',
            target_id: tournamentId,
            details: JSON.stringify({ forUserId, gameName: result.game.name, tournamentId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        // Courtesy DM — never allowed to fail the request.
        trackBackground(notifyQueuedOnBehalf({
            forUserId, roomId, tournamentName: result.tournament.name, gameName: result.game.name,
        })).catch(() => {});

        logInfo(`Admin queue-on-behalf: ${req.user!.username} queued ${result.game.name} for ${forUserId} in ${result.tournament.name}`);

        // A6: queued on hold, and allowed once straight away. A refusal here
        // leaves the pick queued and says why.
        let allowed: { started: boolean } | null = null;
        let allowError: string | null = null;
        if (onCooldown === 'allow' && result.waiting) {
            try {
                allowed = await CooldownOverrideService.allow({ gameId: result.game.id, roomId, ...decisionContext(req) });
            } catch (err) {
                if (!(err instanceof CooldownOverrideError)) throw err;
                allowError = err.message;
            }
        }
        res.json({
            game: result.game, tournament: result.tournament, queueMax: PICK_QUEUE_MAX,
            queue: allowed ? await getPlayerQueue(tournamentId, forUserId) : result.queue,
            waiting: result.waiting, allowed: !!allowed, started: !!allowed?.started, allowError,
        });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/tournaments/:tournamentId/queue):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin removal of a queued row — the on-behalf twin of the player's
// `DELETE /:roomId/queue/:gameId`. Same shape (QUEUED, not a placeholder,
// room-owned) minus the `picker_discord_id === me` ownership clause, which is
// the entire point: an admin may clear anyone's queued pick.
router.delete('/:roomId/admin/tournaments/:tournamentId/queue/:gameId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const gameId = req.params.gameId as string;

        const game = await db.get(
            `SELECT g.id, g.name, g.picker_discord_id, g.tournament_id, t.game_room_id
             FROM games g JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ? AND g.status = 'QUEUED' AND g.name != '[Pending Pick]'`,
            gameId,
        );
        if (!game) return res.status(404).json({ error: 'Queued game not found' });
        if (game.game_room_id !== roomId) return res.status(403).json({ error: 'Game does not belong to this room' });
        if (game.tournament_id !== tournamentId) return res.status(404).json({ error: 'Queued game not found in this tournament' });

        // Delete + renumber in one transaction (v2.126.0) — same contract as
        // the player's own delete above.
        await db.exec('BEGIN TRANSACTION');
        try {
            await db.run('DELETE FROM games WHERE id = ?', gameId);
            await compactQueue(tournamentId, game.picker_discord_id);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK').catch(() => {});
            throw err;
        }

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'pick.queue_remove_on_behalf',
            target_type: 'tournament',
            target_id: tournamentId,
            details: JSON.stringify({ forUserId: game.picker_discord_id, gameName: game.name, gameId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        logInfo(`Admin queue removal: ${req.user!.username} removed queued game ${gameId} (${game.name})`);
        res.json({ success: true, queue: await getPlayerQueue(tournamentId, game.picker_discord_id), queueMax: PICK_QUEUE_MAX });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/tournaments/:tournamentId/queue/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// The player's current queue for one tournament, admin-side (powers the
// queue-on-behalf panel's "what have they already picked?" list).
router.get('/:roomId/admin/tournaments/:tournamentId/queue/:forUserId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;
        const forUserId = req.params.forUserId as string;

        const tournament = await db.get('SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { CooldownOverrideService } = await import('../../services/CooldownOverrideService.js');
        res.json({
            queue: await getPlayerQueue(tournamentId, forUserId), queueMax: PICK_QUEUE_MAX,
            exceptionsOn: await CooldownOverrideService.isOnFor(tournamentId),
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/tournaments/:tournamentId/queue/:forUserId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// P7 — pull an AtGames private tournament's scores into this event.
//
// On-demand only for now: the host presses it, and it is safe to press again
// mid-round because the ingest dedups. Automating it on the round clock is the
// next step; shipping the manual pull first means the whole path (credentials,
// token, window matching, identity) is provable by a room admin without waiting
// for a round to run.
//
// `atgamesTournamentId` in the body links the two tournaments (and is stored),
// so a host never has to touch the DB to attach one. Passing it again with a
// different id re-points the link.
//
// `dryRun: true` (v2.139.0) previews instead: the same fetch, the same window
// matching and the SAME duplicate rule, stopping short of the INSERT. It is the
// honest way to answer "why isn't my score there?" before writing anything, and
// the first thing a host should press when setting this up.
router.post('/:roomId/admin/tournaments/:tournamentId/atgames-sync', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get(
            'SELECT id, format FROM tournaments WHERE id = ? AND game_room_id = ?',
            tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });
        if (tournament.format !== 'event') {
            // Rounds are what a score is matched into. A rotation tournament
            // has no windows to match against, so there is nothing coherent to
            // do here rather than a silently empty result.
            return res.status(400).json({ error: 'AtGames sync only applies to Live Event tournaments' });
        }

        const requested = req.body?.atgamesTournamentId;
        if (requested !== undefined && requested !== null && String(requested).trim() !== '') {
            const value = String(requested).trim();
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
                return res.status(400).json({ error: 'Invalid AtGames tournament id' });
            }
            await db.run('UPDATE tournaments SET atgames_tournament_id = ? WHERE id = ?', value, tournamentId);
        }

        const { AtGamesEventSyncService, AtGamesSyncError } = await import('../../services/AtGamesEventSyncService.js');
        const { AtGamesAuthError } = await import('../../services/AtGamesPrivateClient.js');
        try {
            const dryRun = req.body?.dryRun === true;
            const result = await AtGamesEventSyncService.syncTournament(tournamentId, { dryRun });

            // A dry run changed nothing, so it is not an auditable action.
            if (!dryRun) await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'tournament.atgames_sync',
                target_type: 'tournament',
                target_id: tournamentId,
                details: JSON.stringify(result),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            if (result.affectedGameIds.length > 0) {
                try {
                    const { emitLeaderboardUpdated } = await import('../websocket.js');
                    for (const gameId of result.affectedGameIds) emitLeaderboardUpdated(roomId, { gameId });
                } catch { /* socket optional */ }
            }
            return res.json({ success: true, ...result });
        } catch (err) {
            // Both of these are things a room admin can fix (wrong id, missing
            // or rejected credentials), so they get a 4xx with the reason
            // rather than a generic 500.
            if (err instanceof AtGamesSyncError) {
                return res.status(err.code === 'NOT_FOUND' ? 404 : 400).json({ error: err.message, code: err.code });
            }
            if (err instanceof AtGamesAuthError) {
                return res.status(502).json({ error: err.message, code: 'ATGAMES_AUTH' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/tournaments/:tournamentId/atgames-sync):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Create the AtGames private tournament FOR this event, from inside Arcaid —
// name, window and game list all derived from the event itself, invitation
// code stored and returned so the host can read it to players. Refuses when a
// link already exists (clear it by passing a new id to atgames-sync).
// Whether this room's AtGames account is free to create a tournament (v2.233.0,
// A34). AtGames allows one running-or-upcoming tournament per owner, so the
// create form asks before saving an event it could not link. A failed check
// answers `unknown` rather than blocking: the create itself still says why.
router.get('/:roomId/admin/atgames/owned-open', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { AtGamesEventSyncService, AtGamesSyncError } = await import('../../services/AtGamesEventSyncService.js');
        try {
            const open = await AtGamesEventSyncService.ownedOpenTournament(req.params.roomId as string);
            return res.json({ status: open ? 'busy' : 'free', tournament: open });
        } catch (err) {
            if (err instanceof AtGamesSyncError && err.code === 'NO_CREDENTIALS') {
                return res.json({ status: 'no_account', error: err.message });
            }
            logWarn(`AtGames owned-open check failed for room ${req.params.roomId}: ${err instanceof Error ? err.message : String(err)}`);
            return res.json({ status: 'unknown', error: err instanceof Error ? err.message : 'AtGames check failed' });
        }
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/atgames/owned-open):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/tournaments/:tournamentId/atgames-create', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get(
            'SELECT id, format FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });
        if (tournament.format !== 'event') {
            return res.status(400).json({ error: 'AtGames tournaments can only be created for Live Events' });
        }

        const { AtGamesEventSyncService, AtGamesSyncError } = await import('../../services/AtGamesEventSyncService.js');
        const { AtGamesAuthError, AtGamesApiError } = await import('../../services/AtGamesPrivateClient.js');
        try {
            const result = await AtGamesEventSyncService.createForTournament(tournamentId);

            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'tournament.atgames_create',
                target_type: 'tournament',
                target_id: tournamentId,
                details: JSON.stringify(result),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });
            return res.json({ success: true, ...result });
        } catch (err) {
            // Every refusal leaves a log line. Without one, a create that fails
            // on Arcaid's own checks (no room account, no catalogue match) leaves
            // nothing on the server to explain it.
            if (err instanceof Error) logWarn(`AtGames create refused for event ${tournamentId}: ${err.message}`);
            if (err instanceof AtGamesSyncError) {
                return res.status(err.code === 'NOT_FOUND' ? 404 : 400).json({ error: err.message, code: err.code });
            }
            if (err instanceof AtGamesAuthError) {
                return res.status(502).json({ error: err.message, code: 'ATGAMES_AUTH' });
            }
            if (err instanceof AtGamesApiError) {
                // AtGames itself said no — hand the admin its reason, because
                // the payload contract is reverse-engineered and the body names
                // the field that is wrong.
                return res.status(502).json({ error: err.message, code: 'ATGAMES_REJECTED' });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/tournaments/:tournamentId/atgames-create):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// The AtGames accounts that appear in this event's scores, and who each one is.
//
// Arcaid refuses to guess which local player an AtGames handle belongs to, so
// every ingested score starts anonymous. This is the list a host works through
// to say who is who; it reads the ingested rows, not AtGames, so it works with
// no network call and after the fact.
router.get('/:roomId/admin/tournaments/:tournamentId/atgames-accounts', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get(
            'SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { AtGamesIdentityService } = await import('../../services/AtGamesIdentityService.js');
        res.json(await AtGamesIdentityService.listAccountsForTournament(tournamentId));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/tournaments/:tournamentId/atgames-accounts):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Attach an AtGames account to an Arcaid player, and claim its past scores.
//
// A link is GLOBAL (`user_identity_links` is not room-scoped) while the actor
// here is a ROOM admin — the same asymmetry the iScored identity-claim approval
// already has. It is bounded the same way: the target must be a member of THIS
// room, so a room admin can only ever attach an AtGames account to somebody who
// is already in front of them.
router.post('/:roomId/admin/tournaments/:tournamentId/atgames-links', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get(
            'SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const atgamesAccountId = req.body?.atgamesAccountId;
        const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
        if (!userId) return res.status(400).json({ error: 'userId is required' });

        // Member OR event participant. A fresh test room has NO members —
        // the admin adds themselves to the event by hand, plays, and then the
        // link is refused because a participant is not a member (first live
        // test, 2026-08-26). Someone the admin deliberately put in this event
        // is inside the same trust boundary as a member of the room.
        const { RoomMembershipService } = await import('../../services/RoomMembershipService.js');
        const isMember = await RoomMembershipService.isMember(userId, roomId);
        const isParticipant = !isMember && !!(await db.get(
            'SELECT 1 FROM tournament_participants WHERE tournament_id = ? AND user_id = ?',
            tournamentId, userId,
        ));
        if (!isMember && !isParticipant) {
            return res.status(400).json({ error: 'That player is not a member of this room or a participant in this event' });
        }

        const { AtGamesIdentityService, AtGamesLinkError } = await import('../../services/AtGamesIdentityService.js');
        try {
            const result = await AtGamesIdentityService.linkAccount(atgamesAccountId, userId);

            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'identity.atgames_link',
                target_type: 'user',
                target_id: userId,
                details: JSON.stringify({ atgamesAccountId, tournamentId, ...result }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            if (result.rowsAttributed > 0) {
                try {
                    // Re-attribution can touch rows across every round at once,
                    // so there is no single game to name. Every listener treats
                    // this event as "refetch the room" and ignores the payload
                    // (verified across Scoreboard/Kiosk/Leaderboard) — the empty
                    // gameId satisfies the signature, it is not a lost value.
                    const { emitLeaderboardUpdated } = await import('../websocket.js');
                    emitLeaderboardUpdated(roomId, { gameId: '' });
                } catch { /* socket optional */ }
            }
            return res.json({ success: true, ...result });
        } catch (err) {
            if (err instanceof AtGamesLinkError) {
                return res.status(err.code === 'LINK_CONFLICT' ? 409 : 400).json({ error: err.message, code: err.code });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/tournaments/:tournamentId/atgames-links):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Detach an AtGames account. Its AtGames scores go back to anonymous; nothing
// the player submitted themselves is touched.
router.delete('/:roomId/admin/tournaments/:tournamentId/atgames-links/:atgamesAccountId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get(
            'SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { AtGamesIdentityService, AtGamesLinkError } = await import('../../services/AtGamesIdentityService.js');
        try {
            const result = await AtGamesIdentityService.unlinkAccount(req.params.atgamesAccountId as string);

            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'identity.atgames_unlink',
                target_type: 'user',
                target_id: String(req.params.atgamesAccountId),
                details: JSON.stringify({ tournamentId, ...result }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });
            return res.json({ success: true, ...result });
        } catch (err) {
            if (err instanceof AtGamesLinkError) {
                return res.status(400).json({ error: err.message, code: err.code });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/tournaments/:tournamentId/atgames-links/:atgamesAccountId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});


// Re-run witness verification on a FINISHED event (v2.148.0, P8, ADR 0021).
//
// Why this exists: the frozen `event_result` is what was known at the buzzer,
// but witness reports, check-ins and AtGames identity links keep arriving after
// it. A cabinet that was offline all night uploads in the morning; a player
// links their AtGames account the next day. Before this, every one of those
// landed after the freeze and changed nothing — reported into the void.
//
// It RECOMPUTES and re-freezes, and does nothing else: `event_finished_at`
// stays exactly as it was, `is_active` is untouched, and NOTHING is announced.
// A second podium post to Discord hours after the event would read as a second
// event, so the announce path is deliberately not on this route at all.
router.post('/:roomId/admin/tournaments/:tournamentId/reverify', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.tournamentId as string;

        const tournament = await db.get<{ id: string; format: string | null; event_finished_at: string | null }>(
            'SELECT id, format, event_finished_at FROM tournaments WHERE id = ? AND game_room_id = ?',
            tournamentId, roomId,
        );
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });
        if (tournament.format !== 'event') {
            return res.status(404).json({ error: 'Verification only applies to Live Event tournaments' });
        }
        if (!tournament.event_finished_at) {
            // A running event recomputes its boards on every read anyway, so
            // there is nothing frozen to refresh — 409, not an error the host
            // can act on by pressing again.
            return res.status(409).json({
                error: 'This event has not finished yet — its standings are still live',
                code: 'NOT_FINISHED',
            });
        }

        const { EventResultService } = await import('../../services/EventResultService.js');
        const result = await EventResultService.recomputeFrozenResult(tournamentId);
        if (!result) return res.status(409).json({ error: 'This event has no result to re-verify' });

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'tournament.event_reverify',
            target_type: 'tournament',
            target_id: tournamentId,
            details: JSON.stringify(result),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        return res.json({ success: true, ...result });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/tournaments/:tournamentId/reverify):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});


// v2.9x — shared query-param reader for the two filterable stats endpoints
// below (enhanced/players, games-activity), so their `type`/`from`/`to`
// parsing can't drift between routes. Blank/whitespace-only values are
// treated as absent (a stray `?type=` from a reset UI must not filter).
function parseStatsWindowFilters(req: { query: Record<string, unknown> }): StatsWindowFilters {
    const type = typeof req.query.type === 'string' && req.query.type.trim() ? req.query.type.trim() : undefined;
    const from = typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.trim() : undefined;
    const to = typeof req.query.to === 'string' && req.query.to.trim() ? req.query.to.trim() : undefined;
    return { type, from, to };
}

// Stats
router.get('/:roomId/stats/players', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const players = await StatsService.getAllPlayerStats(req.params.roomId as string);
        res.json(players);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/players):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/stats/player/:identifier', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const identifier = req.params.identifier as string;
        const roomId = req.params.roomId as string;
        const isProviderId = isProviderUserId(identifier);
        const stats = isProviderId
            ? await StatsService.getPlayerStats(identifier, roomId)
            : await StatsService.getPlayerStatsByUsername(identifier, roomId);
        if (!stats) return res.status(404).json({ error: 'Player not found' });
        res.json(stats);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/player/:identifier):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Enhanced stats
// v2.9x — optional `type` (tournament type) + `from`/`to` (ISO, half-open
// [from, to)) query params. See StatsService.StatsWindowFilters for the
// boundary semantics; parseStatsWindowFilters is the shared param reader for
// this route and games-activity below, so the two can't drift.
router.get('/:roomId/stats/enhanced/players', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const filters = parseStatsWindowFilters(req);
        const players = await StatsService.getEnhancedAllPlayerStats(req.params.roomId as string, filters);
        res.json(players);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/enhanced/players):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.1.0: Stats page Combo overview — 4 cards at the top of /:slug/stats.
router.get('/:roomId/stats/overview', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const overview = await StatsService.getRoomOverview(req.params.roomId as string);
        res.json(overview);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/overview):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// B7: the Stats page's Room tab. One cached answer, the same for every viewer.
router.get('/:roomId/stats/room', async (req, res) => {
    try {
        const { RoomStatsService } = await import('../../services/RoomStatsService.js');
        res.json(await RoomStatsService.roomStats(req.params.roomId as string));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/room):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Sprint 7: per-game activity stats for the public Stats page (Games view)
// v2.9x — same optional type/from/to filters as enhanced/players above.
router.get('/:roomId/stats/games-activity', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const filters = parseStatsWindowFilters(req);
        const games = await StatsService.getGameActivityStats(req.params.roomId as string, filters);
        res.json(games);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/games-activity):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/stats/enhanced/player/:identifier', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const identifier = req.params.identifier as string;
        const roomId = req.params.roomId as string;
        const isProviderId = isProviderUserId(identifier);
        const stats = isProviderId
            ? await StatsService.getEnhancedPlayerStats(identifier, roomId)
            : await StatsService.getEnhancedPlayerStatsByUsername(identifier, roomId);
        if (!stats) return res.status(404).json({ error: 'Player not found' });
        // v2.240.0 (B25): name, avatar and table art for the player page.
        res.json(await StatsService.withPagePresentation(stats));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/enhanced/player/:identifier):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// S14 social loops — head-to-head player comparison (public, no middleware —
// mirrors the other stats routes).
router.get('/:roomId/stats/compare', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const a = typeof req.query.a === 'string' ? req.query.a.trim() : '';
        const b = typeof req.query.b === 'string' ? req.query.b.trim() : '';
        if (!a || !b) {
            return res.status(400).json({ error: 'Query params "a" and "b" are required' });
        }
        if (a === b) {
            return res.status(400).json({ error: '"a" and "b" must be different players' });
        }
        const { StatsService } = await import('../../services/StatsService.js');
        const result = await StatsService.comparePlayersHeadToHead(roomId, a, b);
        res.json(result);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/compare):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// All-time player rankings for a game
router.get('/:roomId/stats/game/:name/players', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const { EventResultService } = await import('../../services/EventResultService.js');
        const gameName = req.params.name as string;
        const roomId = req.params.roomId as string;
        // v2.192.0 (W52): same rule as the stats route below - a score an event
        // under 'prevent' does not count never heads the Top Players list.
        const prevented = await EventResultService.preventedHistoryIds(roomId, gameName);
        const rankings = await StatsService.getGamePlayerRankings(gameName, roomId, prevented);
        res.json(rankings);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/players):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// B40.1 (v2.310.0) — the room's score ladder for a game, per engine (median,
// top 25 %, top 10 %, record over each player's best). Same "not counted" rule
// as the routes above.
router.get('/:roomId/stats/game/:name/ladder', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const { EventResultService } = await import('../../services/EventResultService.js');
        const gameName = req.params.name as string;
        const roomId = req.params.roomId as string;
        const prevented = await EventResultService.preventedHistoryIds(roomId, gameName);
        res.json(await StatsService.getGameScoreLadder(gameName, roomId, prevented));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/ladder):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// B40.1 (v2.310.0) — the signed-in player's own numbers on this game in this
// room, found by their account id (no typed name). `{ stats: null }` when they
// have no counted score here.
router.get('/:roomId/stats/game/:name/me', requireLinkedUser, async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const { EventResultService } = await import('../../services/EventResultService.js');
        const gameName = req.params.name as string;
        const roomId = req.params.roomId as string;
        const prevented = await EventResultService.preventedHistoryIds(roomId, gameName);
        const stats = await StatsService.getViewerGameStats(gameName, roomId, req.user!.discordId!, prevented);
        res.json({ stats });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/me):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// B40.2 / B40.3 — the same game beyond this room: the Global board of the
// catalogue game it is linked to, and the viewer's own rooms. `linked: false`
// when the room's game has no catalogue link, so there is nothing to match by.
// The answer depends on who asks (You, and which rooms count): no server cache,
// and `no-store` for every cache after it.
router.get('/:roomId/stats/game/:name/scope/global', optionalDiscordUser, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const { GameStatsScopeService } = await import('../../services/GameStatsScopeService.js');
        const globalGameId = await GameStatsScopeService.linkedCatalogueGame(req.params.roomId as string, req.params.name as string);
        if (!globalGameId) return res.json({ linked: false });
        const boards = await GameStatsScopeService.globalBoards(globalGameId, req.user?.discordId ?? null);
        res.json({ linked: true, globalGameId, boards });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/scope/global):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/stats/game/:name/scope/my-rooms', requireLinkedUser, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const { GameStatsScopeService } = await import('../../services/GameStatsScopeService.js');
        const globalGameId = await GameStatsScopeService.linkedCatalogueGame(req.params.roomId as string, req.params.name as string);
        if (!globalGameId) return res.json({ linked: false });
        const { rooms, boards } = await GameStatsScopeService.myRoomsBoards(globalGameId, req.user!.discordId!);
        res.json({ linked: true, globalGameId, rooms, boards });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/scope/my-rooms):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// B43 — which catalogue game this room's game IS, for the game page's links. The
// Stats tab's Global scope uses the same rule (links only, never a name search),
// so the page and the tab cannot open two different games. Null = no link.
router.get('/:roomId/games/:gameName/catalogue-game', async (req, res) => {
    try {
        const { GameStatsScopeService } = await import('../../services/GameStatsScopeService.js');
        const globalGameId = await GameStatsScopeService.linkedCatalogueGame(req.params.roomId as string, req.params.gameName as string);
        res.json({ globalGameId });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/:gameName/catalogue-game):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Per-game player stats
router.get('/:roomId/stats/game/:name/player/:identifier', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const gameName = req.params.name as string;
        const identifier = req.params.identifier as string;
        const roomId = req.params.roomId as string;
        const stats = await StatsService.getPlayerGameStats(identifier, gameName, roomId);
        if (!stats) return res.status(404).json({ error: 'No stats found for this player and game' });
        res.json(stats);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name/player/:identifier):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Batched score counts per player across multiple games in one call — the scoreboard
// renders up to ~50 cards per page and each used to call the single-game route below
// on mount, brushing the per-IP rate limiter (v2.18.1 incident, see CHANGELOG).
// GET /:roomId/score-counts?gameIds=id1,id2,...  ->  { counts: { [gameId]: { [player]: count } } }
// GET /:roomId/score-counts?gameName=name1&gameName=name2  ->  { counts: { [gameName]: { [player]: count } } }
// (both may be supplied together; response keys are the raw ids/names the caller
// sent, merged into one map). gameName covers cards whose id is a catalogue id rather
// than a games-table id (non-active games) — the caller falls back to name-keyed lookup.
// One whole name each, so a name may hold a comma (B45). The older `gameNames=name1,name2`
// stays for one release: a page the service worker still holds sends it.
// Registered before the single-game route below for readability; the two paths don't
// actually shadow each other (Express matches on path segments, not query strings, and
// this route has no trailing /:gameId segment), so ordering isn't load-bearing here.
router.get('/:roomId/score-counts', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const rawGameIds = typeof req.query.gameIds === 'string' ? req.query.gameIds : '';
        const gameIds = Array.from(new Set(
            rawGameIds.split(',').map(id => id.trim()).filter(id => id.length > 0)
        )).slice(0, 100);
        const rawGameNames = typeof req.query.gameNames === 'string' ? req.query.gameNames : '';
        const wholeNames = [req.query.gameName].flat().filter((n): n is string => typeof n === 'string' && n.length > 0);
        const gameNames = Array.from(new Set([
            ...wholeNames,
            ...rawGameNames.split(',').map(name => name.trim()).filter(name => name.length > 0),
        ])).slice(0, 100);

        if (gameIds.length === 0 && gameNames.length === 0) {
            return res.status(400).json({ error: 'gameIds and/or gameName query parameter is required' });
        }

        const db = await getDatabase();

        const counts: Record<string, Record<string, number>> = {};

        if (gameIds.length > 0) {
            // Look up game names so we can also match score_history entries with game_id=NULL
            // (e.g. community scores logged without a game_id) — same fallback the single-game
            // route below uses via ScoreHistoryService.getPlayerScoreCounts.
            const gameRows = await db.all(
                `SELECT id, name FROM games WHERE id IN (${gameIds.map(() => '?').join(',')})`,
                ...gameIds
            );
            const nameById = new Map<string, string>();
            for (const row of gameRows) {
                nameById.set(String((row as any).id), (row as any).name);
            }

            const valuesParams: any[] = [];
            for (const gameId of gameIds) {
                valuesParams.push(gameId, nameById.get(gameId) ?? null);
            }

            const rows = await db.all(
                `WITH requested(req_game_id, req_game_name) AS (
                    VALUES ${gameIds.map(() => '(?, ?)').join(', ')}
                 )
                 SELECT r.req_game_id as req_game_id, LOWER(sh.iscored_username) as player_key, COUNT(DISTINCT COALESCE(sh.same_play_of, sh.id)) as cnt
                 FROM requested r
                 JOIN score_history sh
                   ON sh.game_room_id = ?
                  AND (sh.game_id = r.req_game_id
                       OR (sh.game_id IS NULL AND r.req_game_name IS NOT NULL AND LOWER(sh.game_name) = LOWER(r.req_game_name)))
                 GROUP BY r.req_game_id, LOWER(sh.iscored_username)
                 HAVING cnt > 1`,
                ...valuesParams, roomId
            );

            for (const gameId of gameIds) {
                counts[gameId] = {};
            }
            for (const row of rows) {
                const r = row as any;
                const gid = String(r.req_game_id);
                if (!counts[gid]) counts[gid] = {};
                counts[gid][r.player_key] = r.cnt;
            }
        }

        if (gameNames.length > 0) {
            const nameRows = await db.all(
                `WITH requested(req_game_name) AS (
                    VALUES ${gameNames.map(() => '(?)').join(', ')}
                 )
                 SELECT r.req_game_name as req_game_name, LOWER(sh.iscored_username) as player_key, COUNT(DISTINCT COALESCE(sh.same_play_of, sh.id)) as cnt
                 FROM requested r
                 JOIN score_history sh
                   ON sh.game_room_id = ?
                  AND LOWER(sh.game_name) = LOWER(r.req_game_name)
                 GROUP BY r.req_game_name, LOWER(sh.iscored_username)
                 HAVING cnt > 1`,
                ...gameNames, roomId
            );

            for (const gameName of gameNames) {
                if (!counts[gameName]) counts[gameName] = {};
            }
            for (const row of nameRows) {
                const r = row as any;
                // req_game_name is the bound parameter value echoed back verbatim by the
                // VALUES clause — exactly the string the caller sent, no re-casing needed.
                const name = String(r.req_game_name);
                if (!counts[name]) counts[name] = {};
                counts[name][r.player_key] = r.cnt;
            }
        }

        res.json({ counts });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-counts):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Score counts per player for a game (for showing expand button only when multiple scores exist)
router.get('/:roomId/score-counts/:gameId', async (req, res) => {
    try {
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const counts = await ScoreHistoryService.getPlayerScoreCounts(roomId, gameId);
        res.json(counts);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-counts/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Score history for a player on a specific game
router.get('/:roomId/score-history/:gameName/player/:identifier', async (req, res) => {
    try {
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const gameName = req.params.gameName as string;
        const identifier = req.params.identifier as string;
        const roomId = req.params.roomId as string;
        const history = await ScoreHistoryService.getPlayerGameHistory(roomId, gameName, identifier);
        res.json(history);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-history/:gameName/player/:identifier):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// All score history for a game
router.get('/:roomId/score-history/:gameName', async (req, res) => {
    try {
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const history = await ScoreHistoryService.getGameHistory(roomId, gameName);
        res.json(history);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-history/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Score submissions for a specific tournament game instance
router.get('/:roomId/score-history/game/:gameId', async (req, res) => {
    try {
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const submissions = await ScoreHistoryService.getGameSubmissions(roomId, gameId);
        res.json(submissions);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-history/game/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * v2.147.0 — public per-score share payload. Backs the per-score Share
 * button (`/:slug/games/:gameName?score=<historyId>` deep link) and the
 * FE's on-load fetch that opens the photo modal for that link. Public — no
 * auth, gated only by `roomVisibilityGate` above like every other public
 * score read (approval rooms 403, suspended rooms 403, open rooms pass).
 */
router.get('/:roomId/score-share/:historyId', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isInteger(historyId) || historyId <= 0) {
            return res.status(404).json({ error: 'Score not found' });
        }

        const db = await getDatabase();
        const row = await db.get<{
            id: number; game_name: string; score: number; created_at: string;
            photo_url: string | null; iscored_username: string;
            discord_user_id: string | null; submitted_by_user_id: string | null;
        }>(
            `SELECT id, game_name, score, created_at, photo_url, iscored_username,
                    discord_user_id, submitted_by_user_id
               FROM score_history
              WHERE id = ? AND game_room_id = ?`,
            historyId, roomId,
        );
        if (!row) return res.status(404).json({ error: 'Score not found' });

        // Display-name resolution doctrine (CLAUDE.md, "Display-name resolution
        // in BE leaderboard queries"): user_mappings resolves an `iscored:*`
        // synthetic id, then user_profiles is keyed on
        // COALESCE(submitted_by_user_id, um.discord_user_id).
        // `resolveProfiles` is that exact rule as a shared helper — reused here
        // rather than hand-rolling the two LEFT JOINs for a single row.
        const { resolveProfiles } = await import('../../services/PlayerProfileResolver.js');
        const [profile] = await resolveProfiles([row]);

        res.json({
            historyId: row.id,
            gameName: row.game_name,
            score: row.score,
            createdAt: row.created_at,
            photoUrl: row.photo_url,
            playerName: profile!.display_name || row.iscored_username,
            iscoredUsername: row.iscored_username,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-share/:historyId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Delete a single score event. Authorization is per-row:
//   - super_admin → any row in any room
//   - room_admin  → any row in a room they admin
//   - player      → only rows they own (submitted_by_user_id matches their discordId)
// Accepts source IN ('tournament','sync','community','vpx','atgames') — the
// last two since v2.156.0 (ADR 0024), backed by the play-scoped
// `auto_score_suppressions` tombstone `deleteEvent` writes. v2.108.0 closed the
// v2.9.0 gap: `ScoreHistoryService.deleteEvent` now cascades a community row
// into its `community_scores` twin (conservative match — see that method) and,
// for every source, soft-deletes the fanned-out `global_scores` row. That last
// cascade is deliberately ONE-WAY: deleting a score from the Global Scoreboard
// via `DELETE /api/me/global-scores/:scoreId` does NOT reach back into the room
// tables. After deletion we recompute the corresponding submissions row from
// the remaining score_history (delete if none left, else update
// score+timestamp). The leaderboard cache for this game is invalidated either
// way.
router.delete('/:roomId/score-history/:historyId', requireLinkedUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });

        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const row = await ScoreHistoryService.getDeletableRow(historyId);
        if (!row) return res.status(404).json({ error: 'Score not found' });
        if (row.game_room_id !== roomId) return res.status(404).json({ error: 'Score not found in this room' });
        // v2.156.0 (ADR 0024) — auto-posted rows ('vpx' / 'atgames') are
        // deletable too: `deleteEvent` writes the play-scoped tombstone that
        // keeps the next cabinet replay / AtGames pull from re-creating them.
        const DELETABLE_SOURCES = ['tournament', 'sync', 'community', 'vpx', 'atgames'];
        if (!DELETABLE_SOURCES.includes(row.source)) {
            return res.status(400).json({ error: 'This score cannot be deleted via this endpoint' });
        }

        const isSuper = req.user!.role === 'super_admin';
        const isRoomAdmin = req.user!.role === 'room_admin' && req.user!.gameRoomIds.includes(roomId);
        const isOwner = !!row.submitted_by_user_id && row.submitted_by_user_id === req.user!.discordId;
        if (!isSuper && !isRoomAdmin && !isOwner) {
            return res.status(403).json({ error: 'You can only delete your own scores' });
        }

        // B1 (ADR 0054): a score that counts in several tournaments is one
        // play. `?scope=play` deletes every row of it, each with its own
        // tombstone; anything else (the default) deletes ONLY this row, so a
        // delete that did not choose never takes more than the row clicked.
        // The rest of the play stays linked; its Global copy goes only with
        // the last row (`deleteEvent` keeps it while another row needs it).
        const scope = req.query.scope === 'play' ? 'play' : 'row';
        const actorId = req.user!.discordId || req.user!.username || 'self';
        let deletedIds: number[];
        if (scope === 'play') {
            const family = await ScoreHistoryService.familyOf(row.id);
            if (family.some(r => r.game_room_id !== roomId)
                || (!isSuper && !isRoomAdmin && family.some(r => r.submitted_by_user_id !== req.user!.discordId))) {
                return res.status(403).json({ error: 'You can only delete your own scores' });
            }
            deletedIds = await ScoreHistoryService.deleteFamily(row, actorId);
        } else {
            // S23.6 — the delete/photo-cleanup/tombstone/recompute/broadcast
            // sequence lives in ScoreHistoryService.deleteEvent so the
            // score-report resolution path shares it verbatim.
            await ScoreHistoryService.deleteEvent(row, actorId);
            deletedIds = [row.id];
        }

        // Activity log: only when an admin used this. Self-delete is mundane
        // and would noise up the room timeline.
        if (isSuper || isRoomAdmin) {
            const { RoomEventService } = await import('../../services/RoomEventService.js');
            RoomEventService.log(roomId, 'score_deleted', {
                gameId: row.game_id,
                gameName: row.game_name,
                player: row.iscored_username,
                score: row.score,
                historyId,
                actor: isSuper ? 'super_admin' : 'room_admin',
            }).catch(() => {});

            // Explicit audit write — auditMiddleware does NOT fire on router
            // routes. Same self-delete exclusion as the RoomEventService call
            // above — only an admin acting on someone else's score is a
            // moderation event worth the audit trail.
            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || 'admin',
                action: 'score.delete',
                target_type: 'score_history',
                target_id: String(historyId),
                details: JSON.stringify({
                    roomId, gameName: row.game_name, player: row.iscored_username, score: row.score,
                    ...(deletedIds.length > 1 ? { samePlay: deletedIds } : {}),
                }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });
        }

        res.json({ success: true, scope, deletedIds });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/score-history/:historyId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * B1 (ADR 0054) - the other tournaments this score's play also counts in, for
 * the delete confirm ("Delete from this tournament only" / "from every
 * tournament"). Names only; the row ids let the page drop what it deleted.
 */
router.get('/:roomId/score-history/:historyId/same-play', requireLinkedUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const play = await ScoreHistoryService.samePlay(historyId);
        if (!play || play.gameRoomId !== roomId) return res.status(404).json({ error: 'Score not found in this room' });
        res.json(play);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-history/:historyId/same-play):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Correct a score's VALUE in place (owner incident 2026-08-30 — a player typed
 * one digit too many on a table that had already rotated to COMPLETED, and
 * Arcaid had no edit path at any privilege level).
 *
 * Authorization tiers, mirroring the sibling DELETE route:
 *   - super_admin → any row
 *   - room_admin  → any row in a room they administer
 *   - the SUBMITTER → their own row, but only while the card is unlocked
 *
 * That third tier is an owner ruling (2026-08-31): "I want players to be able
 * to edit their own scores just as easily, unless the card is locked — in which
 * case they will need an admin." **Unlocked means the game is still ACTIVE** —
 * see `ScoreHistoryService.ownerCorrectionWindow` for why that is the right
 * line and not a new column. v2.149.0 shipped this admin-only; the ruling
 * reverses that deliberately, and the audit row records the player as the
 * actor exactly as it does an admin.
 *

 * Two refusals on top of the tiers (owner ruling 2026-10-25,
 * `src/utils/scoreCorrectionPolicy.ts`):
 *   - a MACHINE-REPORTED row ('vpx' Witness / 'atgames' cabinet pull) is not
 *     editable by ANYONE, admins included — the number is the evidence. A wrong
 *     one is deleted instead (ADR 0024 keeps it from replaying).
 *   - in a Sanctioned or Limited-attempts tournament the SUBMITTER may not
 *     self-correct (`ownerCorrectionWindow` → `'integrity'`).
 *
 * The interesting behaviour — the twin cascades, the recompute, and the
 * iScored re-import guard on a downward correction — lives in
 * `ScoreHistoryService.correctScore`; read its doc comment before changing
 * anything here.
 */
router.patch('/:roomId/score-history/:historyId/score', requireLinkedUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });

        const parsed = CorrectScoreSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid score' });
        }
        const newScore = parsed.data.score;

        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
        const row = await ScoreHistoryService.getDeletableRow(historyId);
        if (!row) return res.status(404).json({ error: 'Score not found' });
        if (row.game_room_id !== roomId) return res.status(404).json({ error: 'Score not found in this room' });
        if (isMachineReportedScore(row.source)) {
            return res.status(403).json({ error: MACHINE_SCORE_NOT_EDITABLE_MESSAGE, reason: 'machine_reported' });
        }
        if (row.score === newScore) {
            return res.status(400).json({ error: 'That is already the recorded score' });
        }

        const isSuper = req.user!.role === 'super_admin';
        const isRoomAdmin = req.user!.role === 'room_admin' && req.user!.gameRoomIds.includes(roomId);
        const isOwner = !!row.submitted_by_user_id && row.submitted_by_user_id === req.user!.discordId;
        if (!isSuper && !isRoomAdmin && !isOwner) {
            return res.status(403).json({ error: 'You can only correct your own scores' });
        }
        // The submitter's window closes when the card locks; an admin's never
        // does. Checked server-side because the FE gate is a rendering hint,
        // not a boundary.
        // B1 (ADR 0054): a correction edits the whole family (one play counting
        // in several tournaments), so the submitter's window must be open on
        // every row of it; a row on a closed card needs an admin.
        const family = await ScoreHistoryService.familyOf(row.id);
        if (family.some(r => isMachineReportedScore(r.source))) {
            return res.status(403).json({ error: MACHINE_SCORE_NOT_EDITABLE_MESSAGE, reason: 'machine_reported' });
        }
        if (!isSuper && !isRoomAdmin) {
            let window = await ScoreHistoryService.ownerCorrectionWindow(row);
            let blocking: typeof row | null = null;
            for (const member of family) {
                if (!window.open) break;
                if (member.id !== row.id) {
                    window = await ScoreHistoryService.ownerCorrectionWindow(member);
                    if (!window.open) blocking = member;
                }
            }
            if (!window.open) {
                // A row of the same play in ANOTHER tournament blocked it: say which.
                let elsewhere = '';
                if (blocking?.submitted_during_tournament_id) {
                    const t = await (await getDatabase()).get<{ name: string }>(
                        'SELECT name FROM tournaments WHERE id = ?', blocking.submitted_during_tournament_id,
                    );
                    elsewhere = t?.name ?? 'another tournament';
                }
                return res.status(403).json({
                    error: blocking
                        ? `This score also counts in "${elsewhere}", ${
                            window.reason === 'verified' ? 'where an admin has verified it'
                                : window.reason === 'integrity' ? 'which keeps its own rules'
                                    : 'where that game is closed'}. A correction changes it everywhere, so ask an admin.`
                        : window.reason === 'verified'
                            ? 'An admin has verified this score — ask them to change it.'
                            : window.reason === 'integrity'
                                ? SELF_CORRECTION_LOCKED_MESSAGE
                                : 'This game is closed — ask an admin to correct the score.',
                    reason: window.reason,
                    ...(blocking ? { blockedBy: 'same_play' } : {}),
                });
            }
        }

        const actor = req.user!.discordId || req.user!.username || 'admin';
        const { suppressedAt, ids: correctedIds } = await ScoreHistoryService.correctFamily(row, newScore, actor);

        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'score_corrected', {
            gameId: row.game_id,
            gameName: row.game_name,
            player: row.iscored_username,
            from: row.score,
            to: newScore,
            historyId,
            // Who did it matters here in a way it does not for a delete: a
            // self-correction is routine, an admin editing someone else's
            // number is a moderation action.
            actor: isSuper ? 'super_admin' : isRoomAdmin ? 'room_admin' : 'self',
        }).catch(() => {});

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor,
            action: 'score.correct',
            target_type: 'score_history',
            target_id: String(historyId),
            details: JSON.stringify({
                roomId, gameName: row.game_name, player: row.iscored_username,
                from: row.score, to: newScore, suppressedAt,
                actor: isSuper ? 'super_admin' : isRoomAdmin ? 'room_admin' : 'self',
                ...(correctedIds.length > 1 ? { samePlay: correctedIds } : {}),
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true, score: newScore, previousScore: row.score, suppressedAt, correctedIds });
    } catch (error) {
        logError('API Error (PATCH rooms/:roomId/score-history/:historyId/score):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * B1 (ADR 0054) - "Also count this score in...". Who may: the score's own
 * submitter, on the same terms as their own-correction tier (the score's card
 * still open, not admin-verified, not in a Sanctioned or Limited-attempts
 * tournament), and room admins. Answers the refusal, or null when allowed.
 */
async function alsoCountRefusal(
    req: { user?: TokenPayload }, roomId: string, historyId: number,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
    const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
    const row = await ScoreHistoryService.getDeletableRow(historyId);
    if (!row || row.game_room_id !== roomId) return { status: 404, body: { error: 'Score not found in this room' } };
    const isSuper = req.user!.role === 'super_admin';
    const isRoomAdmin = req.user!.role === 'room_admin' && req.user!.gameRoomIds.includes(roomId);
    if (isSuper || isRoomAdmin) return null;
    const isOwner = !!row.submitted_by_user_id && row.submitted_by_user_id === req.user!.discordId;
    if (!isOwner) return { status: 403, body: { error: 'You can only count your own scores in another tournament' } };
    const window = await ScoreHistoryService.ownerCorrectionWindow(row);
    if (!window.open) {
        return {
            status: 403,
            body: {
                error: window.reason === 'verified'
                    ? 'An admin has verified this score — ask them to count it elsewhere.'
                    : window.reason === 'integrity'
                        ? 'This score is in a Sanctioned or Limited attempts tournament, which keeps its own rules.'
                        : 'This game is closed — ask an admin.',
                reason: window.reason,
            },
        };
    }
    return null;
}

/** B1 - the other tournaments this score could also count in now, and those it cannot (with why). */
router.get('/:roomId/score-history/:historyId/also-count', requireLinkedUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });
        const refusal = await alsoCountRefusal(req, roomId, historyId);
        if (refusal) return res.status(refusal.status).json(refusal.body);
        const { AlsoCountService } = await import('../../services/AlsoCountService.js');
        const answer = await AlsoCountService.eligible(historyId, req.user ?? null);
        if (!answer.ok) return res.status(answer.status).json({ error: answer.error, ...('code' in answer ? { code: answer.code } : {}) });
        res.json(answer);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/score-history/:historyId/also-count):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * B1 (ADR 0054) - count this score in other Open-play tournaments of the room
 * too, as ONE play linked across them. Body `{ tournamentIds }`; each is gated
 * again and answered on its own (`results[]`: counted or refused + reason).
 */
router.post('/:roomId/score-history/:historyId/also-count', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });
        const parsed = AlsoCountSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid request' });
        const refusal = await alsoCountRefusal(req, roomId, historyId);
        if (refusal) return res.status(refusal.status).json(refusal.body);
        const { AlsoCountService } = await import('../../services/AlsoCountService.js');
        const answer = await AlsoCountService.alsoCount(historyId, parsed.data.tournamentIds, {
            userId: req.user!.discordId || req.user!.username || 'admin',
            token: req.user ?? null,
        });
        if (!answer.ok) return res.status(answer.status).json({ error: answer.error, ...('code' in answer ? { code: answer.code } : {}) });
        res.json(answer);
    } catch (error) {
        logError('API Error (POST rooms/:roomId/score-history/:historyId/also-count):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * S23.7 — verified-score loop (minimal floor).
 *
 * Marks a `score_history` row as admin-verified. Deliberately NOT on the dead
 * legacy `scores` table (zero readers/writers). No auto-verification, no bulk
 * verify, no player-facing "request verification" — this exists so the future
 * self-EDIT question ("can an edit raise a verified score?") is answerable.
 *
 * Room-admin only (`requireAuth + requireRoomAccess`), unlike the sibling
 * DELETE route which also allows self-service on your own row: verifying your
 * own score would defeat the point.
 */
router.post('/:roomId/score-history/:historyId/verify', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });

        const db = await getDatabase();
        const row = await db.get(
            'SELECT id, game_room_id, game_name, iscored_username, score FROM score_history WHERE id = ?',
            historyId,
        );
        if (!row) return res.status(404).json({ error: 'Score not found' });
        if (row.game_room_id !== roomId) return res.status(404).json({ error: 'Score not found in this room' });

        const actor = req.user!.discordId || req.user!.username || 'admin';
        await db.run(
            `UPDATE score_history SET verified_by = ?, verified_at = datetime('now') WHERE id = ?`,
            actor, historyId,
        );

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor,
            action: 'score_verified',
            target_type: 'score_history',
            target_id: String(historyId),
            details: JSON.stringify({
                roomId, gameName: row.game_name,
                player: row.iscored_username, score: row.score,
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        const updated = await db.get(
            'SELECT verified_by, verified_at FROM score_history WHERE id = ?', historyId,
        );
        res.json({ success: true, verified_by: updated?.verified_by, verified_at: updated?.verified_at });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/score-history/:historyId/verify):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** S23.7 — clears the verification set by the route above. */
router.post('/:roomId/score-history/:historyId/unverify', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });

        const db = await getDatabase();
        const row = await db.get(
            'SELECT id, game_room_id, game_name, iscored_username, score FROM score_history WHERE id = ?',
            historyId,
        );
        if (!row) return res.status(404).json({ error: 'Score not found' });
        if (row.game_room_id !== roomId) return res.status(404).json({ error: 'Score not found in this room' });

        const actor = req.user!.discordId || req.user!.username || 'admin';
        await db.run(
            'UPDATE score_history SET verified_by = NULL, verified_at = NULL WHERE id = ?',
            historyId,
        );

        await AuditService.log({
            actor,
            action: 'score_unverified',
            target_type: 'score_history',
            target_id: String(historyId),
            details: JSON.stringify({
                roomId, gameName: row.game_name,
                player: row.iscored_username, score: row.score,
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/score-history/:historyId/unverify):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * S23.6 — room-scoped score report. The global sibling is
 * `POST /api/global/scores/:scoreId/report` (global.ts); this one points at a
 * `score_history` row instead of a `global_scores` row, which is why
 * `score_reports` grew a `score_source` discriminator (migration 134).
 */
router.post('/:roomId/score-history/:historyId/report', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const historyId = parseInt(req.params.historyId as string, 10);
        if (!Number.isFinite(historyId)) return res.status(400).json({ error: 'Invalid history id' });
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null;

        const db = await getDatabase();
        // Must belong to this room and not be orphaned (an orphaned row's game
        // is gone, so there's nothing an admin could act on).
        const row = await db.get(
            'SELECT id FROM score_history WHERE id = ? AND game_room_id = ? AND orphaned_at IS NULL',
            historyId, roomId,
        );
        if (!row) return res.status(404).json({ error: 'Score not found' });

        // Don't let a user report the same score twice while a prior report is open
        const existing = await db.get(
            `SELECT id FROM score_reports
             WHERE score_id = ? AND score_source = 'room_history'
               AND reporter_discord_id = ? AND resolved_at IS NULL`,
            String(historyId), req.user!.discordId,
        );
        if (existing) {
            return res.status(409).json({ error: 'You have already reported this score.' });
        }

        const cryptoMod = await import('crypto');
        const reportId = cryptoMod.randomUUID();
        await db.run(
            `INSERT INTO score_reports (id, score_id, reporter_discord_id, reason, score_source, game_room_id)
             VALUES (?, ?, ?, ?, 'room_history', ?)`,
            reportId, String(historyId), req.user!.discordId, reason, roomId,
        );

        logInfo(`score_history#${historyId} (room ${roomId}) reported by ${req.user!.discordId}`);
        res.status(201).json({ id: reportId });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/score-history/:historyId/report):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/stats/game/:name', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const { EventResultService } = await import('../../services/EventResultService.js');
        const gameName = req.params.name as string;
        const roomId = req.params.roomId as string;
        // v2.190.0 (W22): a score an event under 'prevent' does not count (the
        // witness saw it start before the round opened) never heads the page.
        const prevented = await EventResultService.preventedHistoryIds(roomId, gameName);
        const stats = await StatsService.getGameStats(gameName, roomId, undefined, false, prevented);
        if (!stats) return res.status(404).json({ error: 'Game not found' });
        res.json(stats);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/stats/game/:name):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Community scores
router.get('/:roomId/community-scores/recent', async (req, res) => {
    try {
        const { CommunityScoreService } = await import('../../services/CommunityScoreService.js');
        const activity = await CommunityScoreService.getRecentActivity(req.params.roomId as string);
        res.json(activity);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/community-scores/recent):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/community-scores/:gameName', async (req, res) => {
    try {
        const { CommunityScoreService } = await import('../../services/CommunityScoreService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const leaderboard = await CommunityScoreService.getGameLeaderboard(roomId, gameName);
        res.json(leaderboard);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/community-scores/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Lightweight top-N leaders for a game (Freeplay contextual leaders). B39
// (v2.310.0): read from `score_history`, the union of every score source, like
// the game page's Top Players; `community_scores` holds web-typed scores only.
router.get('/:roomId/community-scores/:gameName/leaders', async (req, res) => {
    try {
        const { StatsService } = await import('../../services/StatsService.js');
        const { EventResultService } = await import('../../services/EventResultService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const limit = Math.min(parseInt(req.query.limit as string) || 5, 20);
        const prevented = await EventResultService.preventedHistoryIds(roomId, gameName);
        const leaders = await StatsService.getGamePlayerRankings(gameName, roomId, prevented);
        res.json(leaders.slice(0, limit));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/community-scores/:gameName/leaders):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/community-scores/:gameName', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(CommunityScoreSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { CommunityScoreService } = await import('../../services/CommunityScoreService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const { score, photo_url } = validationResult.data;

        // v2.79.0 (login mandate) — requireLinkedUser guarantees req.user.discordId
        // here, so resolveSubmitUsername always takes the authed branch: the
        // client-supplied `username` is ignored entirely and the canonical
        // room name is resolved server-side (v2.54.0 username lock).
        if (await refuseNonMemberWrite(req, res, roomId, { gameName, score })) return;
        const resolvedName = await resolveSubmitUsername(req, roomId);
        if (!resolvedName.ok) return res.status(400).json({ error: resolvedName.error });

        // v2.135.0 (ADR 0017) — Live Event window enforcement. Runs BEFORE any
        // write (before the photo is persisted, before CommunityScoreService)
        // so a refused submission leaves nothing behind. Returns ok with no
        // `event` for any game that is not an event round, in which case
        // everything below behaves exactly as it did pre-v2.135.0.
        const gate = await checkEventSubmission({ roomId, gameName: gameName, userId: req.user!.discordId! });
        if (!gate.ok) {
            logScoreRefusal(req, roomId, { gameName, score, gate: 'event', code: gate.code, message: gate.message });
            return res.status(409).json({ error: gate.message, code: gate.code });
        }

        // v2.155.2 — resolve which games row this submission targets ONCE,
        // right after the gate (see the /submit-score site's comment for the
        // full rationale). This legacy route has no `gameId` field in its
        // schema, so the resolver falls back to the name rule.
        const { resolveSubmissionGame } = await import('../../services/SubmissionGameResolver.js');
        const resolvedGame = gate.event
            ? null
            : await resolveSubmissionGame({ roomId, gameName, gameId: null });
        const resolvedTournamentId = gate.event
            ? gate.event.tournamentId
            : (resolvedGame?.status === 'ACTIVE' ? resolvedGame.tournament_id : null);

        // v2.167.0 (ADR 0029) — a tournament that limits attempts takes
        // Castcade scores only; a typed score has no game start to count.
        const attemptGate = await checkAttemptLimitSubmission(resolvedTournamentId);
        if (!attemptGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'limited attempts', code: attemptGate.code, message: attemptGate.message });
            return res.status(409).json({ error: attemptGate.message, code: attemptGate.code });
        }
        // W146 (owner 2026-12-14, ADR 0027 amended) - a Sanctioned tournament
        // takes only machine-reported scores (Witness / Castcade, AtGames).
        const sanctionedGate = await checkSanctionedTypedSubmission(resolvedTournamentId);
        if (!sanctionedGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'sanctioned', code: sanctionedGate.code, message: sanctionedGate.message });
            return res.status(409).json({ error: sanctionedGate.message, code: sanctionedGate.code });
        }
        // v2.179.0 (W39, ADR 0033 §6) — an invite-only tournament takes typed scores from its roster only.
        const rosterGate = await TournamentEntryService.checkRosterSubmission(resolvedTournamentId, req.user!.discordId!);
        if (!rosterGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'roster', code: rosterGate.code, message: rosterGate.message });
            return res.status(403).json({ error: rosterGate.message, code: rosterGate.code });
        }

        // v2.53.0: re-validate the engine/device pair server-side against the
        // game's resolved scope, and DERIVE the legacy platform from it (any
        // client-supplied `platform` is ignored — the pair is authoritative).
        // v2.155.2 — validated against the SAME tournament already resolved.
        const provenance = await ensureProvenanceAllowed({
            roomId, gameName,
            engine: validationResult.data.engine,
            device: validationResult.data.device,
            tournamentId: resolvedTournamentId,
        });
        if (!provenance.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'platform', message: provenance.error });
            return res.status(400).json({ error: provenance.error });
        }
        const { engine, device, platform } = provenance;

        // Security: attribution derives from the verified token, never the
        // request body — the request body doesn't even carry a discord_user_id
        // field (see CommunityScoreSchema).
        // v2.137.0 — this path never carried an exclude flag at all, so it fanned
        // out to the Global Scoreboard regardless of what the player wanted.
        // Now that an account preference exists it has to be honoured here too,
        // or turning sharing off would work on two of the three web paths.
        const excludeFromGlobal = await PreferencesService.resolveExcludeFromGlobal(
            req.user!.discordId,
            req.body?.excludeGlobal === undefined
                ? undefined
                : (req.body.excludeGlobal === 'true' || req.body.excludeGlobal === true),
        );

        const result = await CommunityScoreService.submitScore(roomId, gameName, resolvedName.username, score, req.user!.discordId, photo_url, {
            excludeFromGlobal,
            platform, engine, device,
            tournamentId: resolvedTournamentId,
            gameId: gate.event?.gameId,
        });

        // v2.2.2: sync to iScored when this matches an ACTIVE tournament game.
        // photo_url is a pre-existing URL (not an upload), so no persistentPhotoPath
        // — Playwright fallback will skip the photo copy. API path still syncs.
        const { syncScoreToIScored } = await import('../../services/IScoredSubmitSync.js');
        // trackBackground (v2.99.2): this chain was unawaited AND unregistered
        // since v2.2.2 — it pre-dates the v2.24.1 tracker, whose sweep matched
        // `.catch(() => {})` / `void X()` patterns but not a bare unawaited
        // call. The escaped chain's late getDatabase() during a test reset was
        // the root of the room-visibility-gate / community-scores flake family.
        const communityActiveGame = gate.event
            ? { id: gate.event.gameId }
            : resolvedGame;
        trackBackground(syncScoreToIScored({
            roomId,
            gameName,
            username: result.displayName,
            score,
            platform,
            // v2.155.2 — mirror onto the SAME game the score was written to.
            gameId: communityActiveGame?.id ?? null,
        }));

        res.status(201).json(result);
    } catch (error) {
        if ((error as Error & { code?: string })?.code === 'NAME_NOT_ALLOWED') {
            return res.status(400).json({ error: (error as Error).message, code: 'NAME_NOT_ALLOWED' });
        }
        logError('API Error (POST rooms/:roomId/community-scores/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.79.0 (login mandate) — the v2.2.5 `POST /:roomId/submit/name-check`
// pre-submit guest collision check was removed along with the SubmissionSheet
// guest flow that was its only caller. `RoomNameClaimService.checkAvailability`
// survives as a service method.

// B19 - the room's open tables for the photo page (`/share`), each with whether
// it takes a typed score from this player and, if not, why. Registered after
// `roomVisibilityGate`, so an approval room answers its members only.
router.get('/:roomId/submit-targets', requireLinkedUser, async (req, res) => {
    try {
        const { SubmitTargetsService } = await import('../../services/SubmitTargetsService.js');
        res.json(await SubmitTargetsService.listForRoom(
            req.params.roomId as string, req.user!.discordId!, req.user ?? null,
        ));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/submit-targets):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Score submission with photo upload (public, rate-limited)
// v2.79.0 (login mandate) — every submitter must be logged in (Discord or Google).
router.post('/:roomId/submit-score/:gameName', writeLimiter, requireLinkedUser, requireNotBanned, withUploadErrors(roomAssetUpload.single('photo')), async (req, res) => {
    try {
        const validationResult = validate(ScoreSubmissionSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const roomId = req.params.roomId as string;
        const gameName = req.params.gameName as string;
        const { score } = validationResult.data;
        // v2.137.0 — an explicit choice wins; the account preference fills in
        // when the request says nothing (older clients, and anything without a
        // checkbox to offer).
        const explicitExclude = req.body.excludeGlobal === undefined
            ? undefined
            : (req.body.excludeGlobal === 'true' || req.body.excludeGlobal === true);
        const excludeFromGlobal = await PreferencesService.resolveExcludeFromGlobal(
            req.user!.discordId, explicitExclude,
        );

        // v2.54.0 username lock — see the community-scores handler above.
        // requireLinkedUser guarantees an authed submitter, so the posted
        // `username` (if any) is ignored and the canonical name resolved.
        if (await refuseNonMemberWrite(req, res, roomId, { gameName, score })) return;
        const resolvedName = await resolveSubmitUsername(req, roomId);
        if (!resolvedName.ok) return res.status(400).json({ error: resolvedName.error });

        // v2.135.0 (ADR 0017) — Live Event window enforcement. Runs BEFORE any
        // write (before the photo is persisted, before CommunityScoreService)
        // so a refused submission leaves nothing behind. Returns ok with no
        // `event` for any game that is not an event round, in which case
        // everything below behaves exactly as it did pre-v2.135.0.
        const gate = await checkEventSubmission({ roomId, gameName: gameName, userId: req.user!.discordId! });
        if (!gate.ok) {
            logScoreRefusal(req, roomId, { gameName, score, gate: 'event', code: gate.code, message: gate.message });
            return res.status(409).json({ error: gate.message, code: gate.code });
        }

        // v2.155.1/v2.155.2 — resolve which games row this submission targets
        // ONCE, right after the gate, so the provenance check below, the
        // `submissions` upsert, the `score_history` tournament stamp (inside
        // CommunityScoreService -> ScoreHistoryService.log), the rank card,
        // the iScored mirror, and the leaderboard cache invalidation all agree.
        // A room can have two ACTIVE games sharing this name in different
        // tournaments (the ambiguous-active-games bug) — resolving once and
        // passing the SAME answer everywhere is what closes it. Skipped for an
        // accepted EVENT submission: the gate already resolved that round,
        // and re-running the name lookup here could pick a DIFFERENT round of
        // the same table. See `SubmissionGameResolver.ts`.
        const { resolveSubmissionGame } = await import('../../services/SubmissionGameResolver.js');
        const resolvedGame = gate.event
            ? null
            : await resolveSubmissionGame({
                roomId, gameName, gameId: validationResult.data.gameId ?? null,
            });
        const resolvedTournamentId = gate.event
            ? gate.event.tournamentId
            : (resolvedGame?.status === 'ACTIVE' ? resolvedGame.tournament_id : null);

        // v2.167.0 (ADR 0029) — a tournament that limits attempts takes
        // Castcade scores only; a typed score has no game start to count.
        const attemptGate = await checkAttemptLimitSubmission(resolvedTournamentId);
        if (!attemptGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'limited attempts', code: attemptGate.code, message: attemptGate.message });
            return res.status(409).json({ error: attemptGate.message, code: attemptGate.code });
        }
        // W146 (owner 2026-12-14, ADR 0027 amended) - a Sanctioned tournament
        // takes only machine-reported scores (Witness / Castcade, AtGames).
        const sanctionedGate = await checkSanctionedTypedSubmission(resolvedTournamentId);
        if (!sanctionedGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'sanctioned', code: sanctionedGate.code, message: sanctionedGate.message });
            return res.status(409).json({ error: sanctionedGate.message, code: sanctionedGate.code });
        }
        // v2.179.0 (W39, ADR 0033 §6) — an invite-only tournament takes typed scores from its roster only.
        const rosterGate = await TournamentEntryService.checkRosterSubmission(resolvedTournamentId, req.user!.discordId!);
        if (!rosterGate.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'roster', code: rosterGate.code, message: rosterGate.message });
            return res.status(403).json({ error: rosterGate.message, code: rosterGate.code });
        }

        // v2.53.0: engine/device validated + legacy platform derived (see the
        // community-scores handler above). v2.155.2 — validated against the
        // SAME tournament `resolvedGame`/the gate already decided, not a
        // second independent lookup.
        const provenance = await ensureProvenanceAllowed({
            roomId, gameName,
            engine: validationResult.data.engine,
            device: validationResult.data.device,
            tournamentId: resolvedTournamentId,
        });
        if (!provenance.ok) {
            logScoreRefusal(req, roomId, { gameName: gameName, score, tournamentId: resolvedTournamentId, gate: 'platform', message: provenance.error });
            return res.status(400).json({ error: provenance.error });
        }
        const { engine, device, platform } = provenance;

        // Check if photo is required
        const requirePhoto = await GameRoomSettingsService.get(roomId, 'REQUIRE_SCORE_PHOTO');
        if (requirePhoto === 'true' && !req.file) {
            return res.status(400).json({ error: 'A photo is required with score submissions.' });
        }

        // S11: magic-byte validation — multer only sees the client-supplied MIME
        // type (spoofable), so reject non-image bytes before persisting. Photo is
        // optional here, so only validate when one was actually uploaded.
        if (req.file && !isAllowedImage(req.file.buffer)) {
            return res.status(400).json({ error: 'Invalid image file' });
        }

        // Save photo to persistent storage if provided
        let photoUrl: string | undefined;
        let persistentPhotoPath: string | undefined;
        if (req.file) {
            const ext = (req.file.mimetype === 'image/png' || req.file.mimetype === 'image/apng') ? 'png' : req.file.mimetype === 'image/webp' ? 'webp' : 'jpg';
            const filename = `${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
            const dir = path.join(process.cwd(), 'data', 'score-photos', roomId);
            fs.mkdirSync(dir, { recursive: true });
            persistentPhotoPath = path.join(dir, filename);
            fs.writeFileSync(persistentPhotoPath, req.file.buffer);
            photoUrl = `/api/score-photos/${roomId}/${filename}`;
        }

        // Save to community_scores + score_history. Fan-out to global_scores
        // is handled inside CommunityScoreService.submitScore (best-effort).
        // The service routes username through RoomNameClaimService and returns
        // the resolved displayName (possibly suffixed e.g. "Bob_2").
        const { CommunityScoreService } = await import('../../services/CommunityScoreService.js');
        const result = await CommunityScoreService.submitScore(
            roomId, gameName, resolvedName.username, score, req.user!.discordId, photoUrl, {
                excludeFromGlobal, platform, engine, device,
                tournamentId: resolvedTournamentId,
                gameId: gate.event?.gameId,
            }
        );
        const effectiveUsername = result.displayName;

        // Log activity event
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'score_submission', { gameName, username: effectiveUsername, score }).catch(() => {});

        // Also upsert into submissions so the main leaderboard reflects the highest score.
        // Use the resolved displayName so the submission ID and stored name match
        // the community/score_history rows — keeps the leaderboard grouping clean.
        //
        // v2.155.1: `activeGame` is now the SAME resolution `resolvedGame`
        // made above (or the event round) — replaces this route's OWN name
        // lookup, which used to run independently of ScoreHistoryService.log's
        // and could disagree with it (see SubmissionGameResolver.ts).
        const db = await getDatabase();
        //
        // B49: only an OPEN card takes the score (a late one is free play). The
        // rotation close crowned a closed card's winner from this table.
        const activeGame = gate.event
            ? { id: gate.event.gameId, tournament_id: gate.event.tournamentId }
            : (resolvedGame?.status === 'ACTIVE' ? resolvedGame : null);
        if (activeGame) {
            const submissionId = `${activeGame.id}-${effectiveUsername.toLowerCase()}`;
            const existing = await db.get('SELECT score FROM submissions WHERE id = ?', submissionId);
            if (!existing || score > existing.score) {
                // v2.79.0 (login mandate): every submitter is authed now, so
                // submitted_by_user_id is always set — no anonymous fallback.
                const submittedByUserId = normalizeSubmitterUserId(req.user!.discordId);
                await db.run(
                    `INSERT OR REPLACE INTO submissions (
                        id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp,
                        submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                        submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                        engine, device
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
                    submissionId, activeGame.id, 'COMMUNITY', effectiveUsername, score, photoUrl || null, new Date().toISOString(),
                    roomId, activeGame.tournament_id || null, submittedByUserId, platform,
                    engine, device,
                );
            }
            // v2.155.1 — invalidate the resolved game's cache regardless of
            // whether it was this player's personal best: score_history still
            // gained a row scoped to this game/tournament (times-played, last
            // played), and a stale cache is exactly how the WG-VR incident
            // showed an old best after a real submit landed.
            const { LeaderboardService } = await import('../../services/LeaderboardService.js');
            await LeaderboardService.invalidate(activeGame.id);
        }

        // v2.2.2: iScored sync extracted to a shared helper so all three web
        // submission paths sync identically. Pass the resolved displayName so the
        // name on iScored matches the name on Arcaid's scoreboard.
        const { syncScoreToIScored } = await import('../../services/IScoredSubmitSync.js');
        // trackBackground (v2.99.2) — see the community-scores site's comment.
        trackBackground(syncScoreToIScored({
            roomId,
            gameName,
            username: effectiveUsername,
            score,
            persistentPhotoPath,
            platform,
            // v2.155.2 — mirror onto the SAME game the score was written to.
            gameId: activeGame?.id ?? resolvedGame?.id ?? null,
        }));

        // Identity P2 — offer the claim when the name this score landed under
        // already carries unclaimed iScored-synced history here. Additive; the
        // service swallows its own failures and returns null.
        const { IdentityClaimService } = await import('../../services/IdentityClaimService.js');
        const claimOffer = await IdentityClaimService.claimOfferForSubmit(
            req.user!.discordId!, roomId, effectiveUsername,
        );

        // B1 (ADR 0054) - the other Open-play tournaments this score may also
        // count in, so the sheet can offer them at once (the same answer as
        // `GET .../score-history/:historyId/also-count`). Never costs the score.
        let alsoCount: { historyId: number; eligible: unknown[] } | null = null;
        if (result.historyId != null) {
            try {
                const { AlsoCountService } = await import('../../services/AlsoCountService.js');
                const answer = await AlsoCountService.eligible(result.historyId, req.user ?? null);
                if (answer.ok) alsoCount = { historyId: answer.historyId, eligible: answer.eligible };
            } catch (err) {
                logError('Also count: eligible tournaments not worked out (non-fatal):', err);
            }
        }

        res.status(201).json({ ...result, claimOffer, alsoCount });
    } catch (error) {
        if ((error as Error & { code?: string })?.code === 'NAME_NOT_ALLOWED') {
            return res.status(400).json({ error: (error as Error).message, code: 'NAME_NOT_ALLOWED' });
        }
        logError('API Error (POST rooms/:roomId/submit-score/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * POST /:roomId/freeplay-score — submit a freeplay score for any game in the
 * global catalogue, attributed to this room. The game does NOT need to be an
 * active tournament game in the room. Photo required.
 *
 * Saves to community_scores + score_history (room-scoped views) and fans out
 * to global_scores (subject to room GLOBAL_SCOREBOARD_ENABLED and user exclude_global).
 */
// v2.79.0 (login mandate) — every submitter must be logged in (Discord or Google).
router.post('/:roomId/freeplay-score', writeLimiter, requireLinkedUser, requireNotBanned, withUploadErrors(roomAssetUpload.single('photo')), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        // v2.5.0: switched from inline checks to FreeplayScoreSchema so all
        // three web submit paths share validation shape (incl. required
        // `platform` field).
        const validationResult = validate(FreeplayScoreSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { globalGameId, score, excludeGlobal: explicitExcludeGlobal } = validationResult.data;
        const excludeFromGlobal = await PreferencesService.resolveExcludeFromGlobal(
            req.user!.discordId, explicitExcludeGlobal,
        );

        // v2.54.0 username lock — see the community-scores handler above.
        // requireLinkedUser guarantees an authed submitter, so the posted
        // `username` (if any) is ignored and the canonical name resolved.
        if (await refuseNonMemberWrite(req, res, roomId, { gameName: null, score })) return;
        const resolvedName = await resolveSubmitUsername(req, roomId);
        if (!resolvedName.ok) return res.status(400).json({ error: resolvedName.error });

        // Photo is required for freeplay (no tournament cross-check, so evidence matters)
        if (!req.file) {
            return res.status(400).json({ error: 'A photo is required for freeplay score submissions.' });
        }

        // S11: magic-byte validation (see submit-score). Photo is guaranteed
        // present here by the guard above, so validate unconditionally.
        if (!isAllowedImage(req.file.buffer)) {
            return res.status(400).json({ error: 'Invalid image file' });
        }

        // Resolve the game from the global catalogue
        const db = await getDatabase();
        const globalGame = await db.get(
            'SELECT id, name FROM global_games WHERE id = ? AND status = \'approved\'',
            globalGameId
        );
        if (!globalGame) {
            return res.status(404).json({ error: 'Game not found in the global catalogue' });
        }

        // v2.135.0 (ADR 0017) — Live Event window enforcement, on the CANONICAL
        // catalogue name (freeplay resolves the game by id, but event rounds are
        // matched by name like every other submit path). Before the photo is
        // written to disk, so a refused submission leaves no orphan file.
        const gate = await checkEventSubmission({
            roomId, gameName: globalGame.name, userId: req.user!.discordId!,
        });
        if (!gate.ok) {
            logScoreRefusal(req, roomId, { gameName: globalGame.name, score, gate: 'event', code: gate.code, message: gate.message });
            return res.status(409).json({ error: gate.message, code: gate.code });
        }

        // v2.155.1/v2.155.2 — resolve which games row this submission targets
        // ONCE, right after the gate, so the provenance check below, the
        // `submissions` upsert, the `score_history` tournament stamp, the
        // rank card, the iScored mirror, and the leaderboard cache
        // invalidation all agree (see the /submit-score site's comment for
        // the full rationale). Skipped for an accepted EVENT submission: the
        // gate already resolved that round.
        const { resolveSubmissionGame } = await import('../../services/SubmissionGameResolver.js');
        const resolvedGame = gate.event
            ? null
            : await resolveSubmissionGame({
                roomId, gameName: globalGame.name, gameId: validationResult.data.gameId ?? null,
            });
        const resolvedTournamentId = gate.event
            ? gate.event.tournamentId
            : (resolvedGame?.status === 'ACTIVE' ? resolvedGame.tournament_id : null);

        // v2.167.0 (ADR 0029) — a tournament that limits attempts takes
        // Castcade scores only; a typed score has no game start to count.
        const attemptGate = await checkAttemptLimitSubmission(resolvedTournamentId);
        if (!attemptGate.ok) {
            logScoreRefusal(req, roomId, { gameName: globalGame.name, score, tournamentId: resolvedTournamentId, gate: 'limited attempts', code: attemptGate.code, message: attemptGate.message });
            return res.status(409).json({ error: attemptGate.message, code: attemptGate.code });
        }
        // W146 (owner 2026-12-14, ADR 0027 amended) - a Sanctioned tournament
        // takes only machine-reported scores (Witness / Castcade, AtGames).
        const sanctionedGate = await checkSanctionedTypedSubmission(resolvedTournamentId);
        if (!sanctionedGate.ok) {
            logScoreRefusal(req, roomId, { gameName: globalGame.name, score, tournamentId: resolvedTournamentId, gate: 'sanctioned', code: sanctionedGate.code, message: sanctionedGate.message });
            return res.status(409).json({ error: sanctionedGate.message, code: sanctionedGate.code });
        }
        // v2.179.0 (W39, ADR 0033 §6) — an invite-only tournament takes typed scores from its roster only.
        const rosterGate = await TournamentEntryService.checkRosterSubmission(resolvedTournamentId, req.user!.discordId!);
        if (!rosterGate.ok) {
            logScoreRefusal(req, roomId, { gameName: globalGame.name, score, tournamentId: resolvedTournamentId, gate: 'roster', code: rosterGate.code, message: rosterGate.message });
            return res.status(403).json({ error: rosterGate.message, code: rosterGate.code });
        }

        // v2.53.0: validate engine/device + derive the legacy platform for this
        // game in this room (uses the canonical name, since freeplay catalogue
        // lookups go by name not id from here on). v2.155.2 — validated
        // against the SAME tournament already resolved above.
        const provenance = await ensureProvenanceAllowed({
            roomId,
            gameName: globalGame.name,
            engine: validationResult.data.engine,
            device: validationResult.data.device,
            tournamentId: resolvedTournamentId,
        });
        if (!provenance.ok) {
            logScoreRefusal(req, roomId, { gameName: globalGame.name, score, tournamentId: resolvedTournamentId, gate: 'platform', message: provenance.error });
            return res.status(400).json({ error: provenance.error });
        }
        const { engine, device, platform } = provenance;

        // Persist photo
        const ext = (req.file.mimetype === 'image/png' || req.file.mimetype === 'image/apng') ? 'png' : req.file.mimetype === 'image/webp' ? 'webp' : 'jpg';
        const filename = `${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
        const dir = path.join(process.cwd(), 'data', 'score-photos', roomId);
        fs.mkdirSync(dir, { recursive: true });
        const persistentPhotoPath = path.join(dir, filename);
        fs.writeFileSync(persistentPhotoPath, req.file.buffer);
        const photoUrl = `/api/score-photos/${roomId}/${filename}`;

        // Save to community_scores (room-scoped) — uses the global_games.name for
        // consistent cross-referencing. CommunityScoreService will also fan-out to
        // global_scores via GlobalScoreService, respecting exclude_from_global.
        // Returns resolved displayName when the requested username collided.
        const { CommunityScoreService } = await import('../../services/CommunityScoreService.js');
        const result = await CommunityScoreService.submitScore(
            roomId,
            globalGame.name,
            resolvedName.username,
            score,
            req.user!.discordId,
            photoUrl,
            {
                excludeFromGlobal, platform, engine, device,
                tournamentId: resolvedTournamentId,
                gameId: gate.event?.gameId,
            }
        );

        // v2.2.0: use the resolved displayName (possibly suffixed) for activity
        // logging and the submissions upsert, so leaderboard groupings match
        // what's stored in community_scores/score_history.
        const effectiveUsername = result.displayName;

        // Log activity
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'freeplay_score_submission', {
            globalGameId,
            gameName: globalGame.name,
            username: effectiveUsername,
            score,
        }).catch(() => {});

        // v2.0.3: if this room has an ACTIVE tournament game matching
        // this name, upsert into submissions too so the Tournament card
        // reflects the score. Matches the behavior of /submit-score — the path
        // a user takes to submit shouldn't change whether the score counts
        // toward the active tournament.
        // v2.135.0 (ADR 0017): see the /submit-score site — an accepted event
        // submission targets the resolved round, never the name lookup.
        // v2.155.1: `activeGame` is now the SAME `resolvedGame` resolved above
        // — replaces this route's own independent name lookup (see
        // SubmissionGameResolver.ts / the /submit-score site's comment).
        //
        // B49: only an OPEN card takes the score (a late one is free play). The
        // rotation close crowned a closed card's winner from this table.
        const activeGame = gate.event
            ? { id: gate.event.gameId, tournament_id: gate.event.tournamentId }
            : (resolvedGame?.status === 'ACTIVE' ? resolvedGame : null);
        if (activeGame) {
            const submissionId = `${activeGame.id}-${effectiveUsername.toLowerCase()}`;
            const existing = await db.get('SELECT score FROM submissions WHERE id = ?', submissionId);
            if (!existing || score > existing.score) {
                // v2.79.0 (login mandate): every submitter is authed now, so
                // submitted_by_user_id is always set — no anonymous fallback.
                const { normalizeSubmitterUserId } = await import('../../services/SubmissionContextService.js');
                const submittedByUserId = normalizeSubmitterUserId(req.user!.discordId);
                await db.run(
                    `INSERT OR REPLACE INTO submissions (
                        id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp,
                        submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                        submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                        engine, device
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
                    submissionId, activeGame.id, 'COMMUNITY', effectiveUsername, score, photoUrl, new Date().toISOString(),
                    roomId, activeGame.tournament_id || null, submittedByUserId, platform,
                    engine, device,
                );
            }
            // v2.155.1 — invalidate regardless of whether it was this
            // player's personal best (see the /submit-score site's comment).
            const { LeaderboardService } = await import('../../services/LeaderboardService.js');
            await LeaderboardService.invalidate(activeGame.id);
        }

        // v2.2.2: sync to iScored too when the freeplay target matches an ACTIVE
        // tournament game. Closes the "freeplay scores never reach iScored" gap.
        const { syncScoreToIScored } = await import('../../services/IScoredSubmitSync.js');
        // trackBackground (v2.99.2) — see the community-scores site's comment.
        trackBackground(syncScoreToIScored({
            roomId,
            gameName: globalGame.name,
            username: effectiveUsername,
            score,
            persistentPhotoPath,
            platform,
            // v2.155.2 — mirror onto the SAME game the score was written to.
            gameId: activeGame?.id ?? resolvedGame?.id ?? null,
        }));

        // Identity P2 — see the submit-score handler's note.
        const { IdentityClaimService } = await import('../../services/IdentityClaimService.js');
        const claimOffer = await IdentityClaimService.claimOfferForSubmit(
            req.user!.discordId!, roomId, effectiveUsername,
        );

        res.status(201).json({
            id: result.id,
            gameName: globalGame.name,
            displayName: result.displayName,
            suffixed: result.suffixed,
            requested: result.requested,
            claimOffer,
        });
    } catch (error) {
        if ((error as Error & { code?: string })?.code === 'NAME_NOT_ALLOWED') {
            return res.status(400).json({ error: (error as Error).message, code: 'NAME_NOT_ALLOWED' });
        }
        logError('API Error (POST rooms/:roomId/freeplay-score):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ─── Lobby Feed ───

// Public feed — no auth required, optional player token for friend events
router.get('/:roomId/lobby/feed', async (req, res) => {
    try {
        const { LobbyFeedService } = await import('../../services/LobbyFeedService.js');
        const roomId = req.params.roomId as string;
        const limit = parseInt(req.query.limit as string) || 20;
        const before = req.query.before as string | undefined;
        const typesParam = req.query.types as string | undefined;
        const types = typesParam ? typesParam.split(',').filter(Boolean) : undefined;

        // If viewer is authenticated, pass their ID for targeted events (friend scores)
        const viewerUserId = req.user?.discordId;

        const feed = await LobbyFeedService.getFeed(roomId, {
            limit: Math.min(limit, 50),
            before,
            types,
            viewerUserId,
        });

        res.json(feed);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/lobby/feed):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin curated feed posts
router.post('/:roomId/lobby/feed', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { LobbyFeedService } = await import('../../services/LobbyFeedService.js');
        const roomId = req.params.roomId as string;
        const { type, title, subtitle } = req.body;

        if (!type || !title) {
            return res.status(400).json({ error: 'type and title are required' });
        }

        if (!['admin_message', 'admin_shoutout'].includes(type)) {
            return res.status(400).json({ error: 'type must be admin_message or admin_shoutout' });
        }

        const id = await LobbyFeedService.emit({
            gameRoomId: roomId,
            type,
            source: 'admin',
            icon: type === 'admin_shoutout' ? '⭐' : '📢',
            title,
            subtitle,
        });

        res.status(201).json({ id });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/lobby/feed):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Room Scores — every score ever set in this room, best-per-player-per-game
// across sources (score_history alone; see RoomScoresService). Public, no
// middleware (mirrors /:roomId/leaderboard) but decodes an OPTIONAL Bearer
// player token best-effort to attach a per-card viewerEntry — never 401s.
// v2.0.x renamed from /:roomId/community-leaderboards (scores-page-redesign);
// the only repo consumer (GamesTabView.tsx) is being replaced in the same
// redesign, so no back-compat alias.
router.get('/:roomId/room-scores', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const validationResult = validate(RoomScoresQuerySchema, req.query);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { sort, limit, offset, search } = validationResult.data;

        // Identify the viewer from a player token (same alias-resolution
        // block as /:roomId/leaderboard) so viewerEntry matches the same
        // partition the ranking query collapses by
        // (COALESCE(submitted_by_user_id, 'iscored:'||LOWER(iscored_username))).
        let viewerDiscordId: string | null = null;
        const viewerAliases = new Set<string>();
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            try {
                const { verifyToken } = await import('../auth.js');
                const payload = verifyToken(authHeader.slice(7));
                if (payload?.discordId) {
                    viewerDiscordId = await IdentityLinkService.resolveCanonical(payload.discordId);
                    const db = await getDatabase();
                    const aliasRows = await db.all(
                        'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ?',
                        viewerDiscordId
                    ) as Array<{ iscored_username: string }>;
                    for (const a of aliasRows) viewerAliases.add(a.iscored_username.toLowerCase());
                    if (payload.username) viewerAliases.add((payload.username as string).toLowerCase());
                }
            } catch {
                // Invalid token — ignore, viewer is anonymous
            }
        }

        const result = await RoomScoresService.getRoomScores(roomId, {
            sort,
            limit,
            offset,
            search,
            viewer: viewerDiscordId ? { discordId: viewerDiscordId, aliases: viewerAliases } : undefined,
        });

        res.json(result);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/room-scores):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ── Lobby Content (announcements, shelf, config) ──

// Public: active announcements
router.get('/:roomId/lobby/announcements', async (req, res) => {
    try {
        const { AnnouncementService } = await import('../../services/AnnouncementService.js');
        const announcements = await AnnouncementService.getActive(req.params.roomId as string);
        res.json(announcements);
    } catch (error) {
        logError('API Error (GET lobby/announcements):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: all announcements (includes expired/scheduled)
router.get('/:roomId/lobby/announcements/all', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { AnnouncementService } = await import('../../services/AnnouncementService.js');
        const announcements = await AnnouncementService.getAll(req.params.roomId as string);
        res.json(announcements);
    } catch (error) {
        logError('API Error (GET lobby/announcements/all):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: create announcement
router.post('/:roomId/lobby/announcements', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const { title, body, image_url, cta_url, cta_label, type, event_datetime, display_from, display_until, sort_order } = req.body;
        if (!title) return res.status(400).json({ error: 'title is required' });
        const { AnnouncementService } = await import('../../services/AnnouncementService.js');
        const announcement = await AnnouncementService.create(req.params.roomId as string, {
            title, body, image_url, cta_url, cta_label, type, event_datetime, display_from, display_until, sort_order,
        });
        res.status(201).json(announcement);
    } catch (error) {
        logError('API Error (POST lobby/announcements):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: update announcement
router.put('/:roomId/lobby/announcements/:id', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const { AnnouncementService } = await import('../../services/AnnouncementService.js');
        const updated = await AnnouncementService.update(req.params.roomId as string, req.params.id as string, req.body ?? {});
        if (!updated) return res.status(404).json({ error: 'Not found' });
        res.json(updated);
    } catch (error) {
        logError('API Error (PUT lobby/announcements/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: delete announcement
router.delete('/:roomId/lobby/announcements/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { AnnouncementService } = await import('../../services/AnnouncementService.js');
        const removed = await AnnouncementService.delete(req.params.roomId as string, req.params.id as string);
        if (!removed) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (DELETE lobby/announcements/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Public: community shelf items
router.get('/:roomId/lobby/shelf', async (req, res) => {
    try {
        const { CommunityShelfService } = await import('../../services/CommunityShelfService.js');
        const items = await CommunityShelfService.getAll(req.params.roomId as string);
        res.json(items);
    } catch (error) {
        logError('API Error (GET lobby/shelf):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: add shelf item
router.post('/:roomId/lobby/shelf', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { url, title, type, thumbnail, description, sort_order } = req.body;
        if (!url || !title) return res.status(400).json({ error: 'url and title are required' });
        const { CommunityShelfService } = await import('../../services/CommunityShelfService.js');
        const item = await CommunityShelfService.create(req.params.roomId as string, {
            url, title, type, thumbnail, description, sort_order,
        });
        res.status(201).json(item);
    } catch (error) {
        logError('API Error (POST lobby/shelf):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: update shelf item
router.put('/:roomId/lobby/shelf/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CommunityShelfService } = await import('../../services/CommunityShelfService.js');
        const updated = await CommunityShelfService.update(req.params.roomId as string, req.params.id as string, req.body ?? {});
        if (!updated) return res.status(404).json({ error: 'Not found' });
        res.json(updated);
    } catch (error) {
        logError('API Error (PUT lobby/shelf/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: delete shelf item
router.delete('/:roomId/lobby/shelf/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CommunityShelfService } = await import('../../services/CommunityShelfService.js');
        const removed = await CommunityShelfService.delete(req.params.roomId as string, req.params.id as string);
        if (!removed) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (DELETE lobby/shelf/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: reorder shelf items
router.put('/:roomId/lobby/shelf-reorder', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { orderedIds } = req.body;
        if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds array is required' });
        const { CommunityShelfService } = await import('../../services/CommunityShelfService.js');
        await CommunityShelfService.reorder(req.params.roomId as string, orderedIds);
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (PUT lobby/shelf-reorder):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Public: lobby config (social links, pinned message, feed settings)
router.get('/:roomId/lobby/config', async (req, res) => {
    try {
        const { GameRoomSettingsService } = await import('../../services/GameRoomSettingsService.js');
        const roomId = req.params.roomId as string;
        const [socialLinks, pinnedMessage, feedSettings, defaultLanding] = await Promise.all([
            GameRoomSettingsService.get(roomId, 'LOBBY_SOCIAL_LINKS'),
            GameRoomSettingsService.get(roomId, 'LOBBY_PINNED_MESSAGE'),
            GameRoomSettingsService.get(roomId, 'LOBBY_FEED_SETTINGS'),
            GameRoomSettingsService.get(roomId, 'LOBBY_DEFAULT_LANDING'),
        ]);
        res.json({
            socialLinks: socialLinks ? JSON.parse(socialLinks) : [],
            pinnedMessage: pinnedMessage ? JSON.parse(pinnedMessage) : null,
            feedSettings: feedSettings ? JSON.parse(feedSettings) : null,
            defaultLanding: defaultLanding === 'true',
        });
    } catch (error) {
        logError('API Error (GET lobby/config):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Admin: save lobby config
router.put('/:roomId/lobby/config', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const { GameRoomSettingsService } = await import('../../services/GameRoomSettingsService.js');
        const roomId = req.params.roomId as string;
        const { socialLinks, pinnedMessage, feedSettings, defaultLanding } = req.body;
        if (socialLinks !== undefined) {
            await GameRoomSettingsService.set(roomId, 'LOBBY_SOCIAL_LINKS', JSON.stringify(socialLinks));
        }
        if (pinnedMessage !== undefined) {
            await GameRoomSettingsService.set(roomId, 'LOBBY_PINNED_MESSAGE', JSON.stringify(pinnedMessage));
        }
        if (feedSettings !== undefined) {
            await GameRoomSettingsService.set(roomId, 'LOBBY_FEED_SETTINGS', JSON.stringify(feedSettings));
        }
        if (defaultLanding !== undefined) {
            await GameRoomSettingsService.set(roomId, 'LOBBY_DEFAULT_LANDING', defaultLanding ? 'true' : 'false');
        }
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (PUT lobby/config):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Game comments & tips. C3: `?scope=room|global|both` (default room) adds the
// Global page's tips for the catalogue game this one is linked to, each tip
// once and tagged by `origin` (CommentService.getRoomView). Behind the room's
// view gate like every room read: an approval room's tips never reach a non-member.
router.get('/:roomId/games/:gameName/comments', optionalDiscordUser, async (req, res) => {
    try {
        const { CommentService, normalizeCommentScope } = await import('../../services/CommentService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const rawType = req.query.type;
        const type = rawType === 'comment' || rawType === 'tip' ? rawType : undefined;
        const scope = normalizeCommentScope(req.query.scope);
        const comments = await CommentService.getRoomView(roomId, gameName, { type, scope });
        // S11: never disclose other users' author ids. The caller's own rows come
        // back under the id they are signed in with, whichever of their linked
        // logins wrote them (the FE shows Edit and Delete on those); everyone
        // else's id is null. A comment from before login was required has no
        // account behind it, so it is nobody's own (D6).
        const callerId = req.user?.discordId;
        const mine = callerId ? await IdentityLinkService.expandCandidates(callerId) : new Set<string>();
        const masked = comments.map(c => ({
            ...c,
            user_id: mine.has(c.user_id) ? callerId : null,
        }));
        res.json(masked);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/:gameName/comments):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.86.0 — comments now require Discord login (closes anonymous spam +
// the banned-user anon bypass; see requireNotBanned's per-submit doc for why
// an anonymous writer was never bannable). Author is the token's discordId
// ONLY — the x-user-id/'anon' fallback that used to attribute guest posts is
// gone, since a request can no longer reach this handler without a Discord
// identity.
router.post('/:roomId/games/:gameName/comments', guestContentLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(GameCommentSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { CommentService } = await import('../../services/CommentService.js');
        const gameName = req.params.gameName as string;
        const roomId = req.params.roomId as string;
        const userId = req.user!.discordId!;
        const { display_name, type, body, share_globally } = validationResult.data;
        // C3: shared only when asked, by a signed-in player, on a game linked to the catalogue.
        const comment = await CommentService.addComment(
            roomId, gameName, userId, display_name, type, body, { shareGlobally: share_globally === true },
        );
        res.status(201).json({ ...comment, shared: comment.global_comment_id !== null });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/games/:gameName/comments):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * D6 — edit your own comment or tip. Runs everything the POST above runs (the
 * room's view gate, login, both bans, the rate limit, the length limits) and
 * changes the text only. The author alone, by account and its linked logins:
 * an admin deletes, never rewrites someone's words.
 */
router.patch('/:roomId/games/:gameName/comments/:id', guestContentLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const commentId = parseInt(req.params.id as string, 10);
        if (!Number.isFinite(commentId)) return res.status(400).json({ error: 'Invalid comment id' });
        const validationResult = validate(EditCommentSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { body } = validationResult.data;

        const { CommentService } = await import('../../services/CommentService.js');
        const comment = await CommentService.getCommentById(commentId);
        if (!comment || comment.hidden_at || comment.game_room_id !== roomId) {
            return res.status(404).json({ error: 'Comment not found' });
        }
        const actor = req.user!.discordId!;
        if (!(await IdentityLinkService.expandCandidates(actor)).has(comment.user_id)) {
            return res.status(403).json({ error: 'You can only edit your own comments' });
        }
        if (body === comment.body) return res.json({ success: true });
        if (!await CommentService.editComment(commentId, body)) {
            return res.status(404).json({ error: 'Comment not found' });
        }

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        // The old text is not in it: an account deletion never reaches the audit log.
        await AuditService.log({
            actor,
            action: 'comment.edit',
            target_type: 'comment',
            target_id: String(commentId),
            details: JSON.stringify({ roomId, author: comment.user_id, type: comment.type, actor: 'self' }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PATCH rooms/:roomId/games/:gameName/comments/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.86.0 — uses `optionalUser` (not `optionalDiscordUser`) so a
// password/local-admin token (no discordId) still populates req.user and can
// hit the super_admin/room_admin authz tiers below. A comment from before
// login was required has no account, so only an admin can delete it (D6).
router.delete('/:roomId/games/:gameName/comments/:id', guestContentLimiter, optionalUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { CommentService } = await import('../../services/CommentService.js');
        const commentId = parseInt(req.params.id as string, 10);
        if (!Number.isFinite(commentId)) return res.status(400).json({ error: 'Invalid comment id' });
        const comment = await CommentService.getCommentById(commentId);
        if (!comment) return res.status(404).json({ error: 'Comment not found' });
        // Room-scope first: comment ids are global sequential integers, so refuse
        // to act on a comment that lives in another room (cross-tenant delete).
        if (comment.game_room_id !== roomId) return res.status(404).json({ error: 'Comment not found in this room' });

        // Tiered authz mirroring the score-history delete (rooms.ts:995):
        //   super_admin → any comment; room_admin → any comment in their room;
        //   author → only their own, by account and its linked logins.
        const isSuper = req.user?.role === 'super_admin';
        const isRoomAdmin = req.user?.role === 'room_admin' && req.user.gameRoomIds.includes(roomId);
        const callerId = req.user?.discordId;
        const isAuthor = !!callerId && (await IdentityLinkService.expandCandidates(callerId)).has(comment.user_id);
        if (!isSuper && !isRoomAdmin && !isAuthor) {
            return res.status(403).json({ error: 'Not authorized' });
        }
        // An author's own delete keeps the row, hidden from everyone; an admin
        // removing someone else's removes it for good.
        if (isAuthor) await CommentService.softDeleteComment(commentId, callerId);
        else await CommentService.deleteComment(commentId);

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: callerId || req.user?.username || 'admin',
            action: 'comment.delete',
            target_type: 'comment',
            target_id: String(commentId),
            details: JSON.stringify({
                roomId, gameRoomId: comment.game_room_id, author: comment.user_id,
                actor: isAuthor ? 'self' : isSuper ? 'super_admin' : 'room_admin',
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/games/:gameName/comments/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Game library search (autocomplete)
router.get('/:roomId/game_library/search', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const q = req.query.q as string;
        if (!q || typeof q !== 'string' || !q.trim()) {
            res.json([]);
            return;
        }
        const results = await GameLibraryService.search(q.trim());
        res.json(results);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game_library/search):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- RetroAchievements on-demand import (contract §2/§3) ---
//
// Room-admin surface. The handler bodies are shared with the super-admin and
// public twins (see src/api/raCatalogueHandlers.ts) — only the middleware
// differs. Search is a read of our own cached master list; the import WRITES
// to the shared catalogue. NOT auto-audited — the app-level `auditLog`
// middleware is mounted before this router's requireAuth sets req.user (see
// ROADMAP.md "Audit"; a prior version of this comment claimed otherwise).
// Left out of the explicit-audit sweep since `raImportHandler` is shared
// across three mount points with different auth (see the matching note in
// admin.ts) — tracked as a gap, not silently fixed here.
router.get('/:roomId/ra-catalogue/search', requireAuth, requireRoomAccess('roomId'), raSearchHandler);
router.post(
    '/:roomId/ra-catalogue/import/:raGameId',
    writeLimiter, requireAuth, requireRoomAccess('roomId'), requireNotBanned,
    raImportHandler,
);

// Game library (room-scoped view).
//
// v2.5.1: rooms no longer maintain a curated subset — every room sees the full
// approved global catalogue. v2.6.0: legacy `game_library` table is dropped;
// reads come straight from `global_games WHERE status='approved'`.
//
// One row per catalogue entry — variants of the same name (e.g. "Carnival
// (Bally, 1948)" vs "(Sega, 1971)") render as distinct rows. The FE
// disambiguates with the manufacturer/year sub-line so the user can tell
// them apart. Stable secondary sort on `(year, manufacturer)` so variants
// of a given name appear oldest-first.
router.get('/:roomId/game_library', async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        // SELECT also pulls the JSON metadata fields used for the FE's free-
        // text search bar (designers, themes, table_authors, aliases). They
        // ship as parsed arrays so the FE doesn't double-parse per row.
        const rows = await db.all(`
            SELECT
                id,
                name,
                COALESCE(display_name, name) AS display_name,
                type,
                manufacturer,
                year,
                platforms,
                features,
                designers,
                themes,
                table_authors,
                aliases,
                COALESCE(local_image_path, wheel_image_path, image_url) AS image_url
            FROM global_games
            WHERE status = 'approved'
            ORDER BY name COLLATE NOCASE ASC,
                     COALESCE(year, 9999) ASC,
                     COALESCE(manufacturer, '') COLLATE NOCASE ASC
        `);
        // Per-room tag map keyed by global_game_id (one query, joined client-side
        // to avoid an N+1 LEFT JOIN against `room_game_tags`).
        const tagMap = await RoomGameTagsService.getTagMapForRoom(roomId);
        const parseJsonArray = (raw: any): string[] => {
            if (!raw) return [];
            try {
                const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
                return Array.isArray(v) ? v.filter((x: any) => typeof x === 'string' && x) : [];
            } catch { return []; }
        };
        // Shim into the GameRow shape the FE expects (extra fields are additive).
        res.json(rows.map((r: any) => ({
            id: r.id,
            name: r.name,
            display_name: r.display_name,
            manufacturer: r.manufacturer || null,
            year: r.year || null,
            // `type` is the game's own kind, `mode` the tournament mode it
            // plays in (arcade and video games are both `videogame`).
            type: r.type,
            mode: modeForCatalogueType(r.type),
            platforms: r.platforms || '[]',
            // C2.3: the availability facts (`vpxs`, `atgames`, `vr`, `bam`) the row's chips show.
            availability: factsForFeatures(parseJsonArray(r.features)),
            atgames_variants: atgamesVariantsForFeatures(parseJsonArray(r.features)),
            image_url: r.image_url || null,
            room_tags: tagMap.get(r.id) ?? [],
            designers: parseJsonArray(r.designers),
            themes: parseJsonArray(r.themes),
            table_authors: parseJsonArray(r.table_authors),
            catalogue_aliases: parseJsonArray(r.aliases),
            // v2.5.1 stubs — these per-row override fields lived on game_library;
            // dropped in v2.6.0. FE renders fallbacks.
            aliases: '',
            style_id: '',
            css_title: '',
            css_initials: '',
            css_scores: '',
            css_box: '',
            bg_color: '',
        })));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game_library):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Per-room game tags (custom platform overlay). See ADR 0008. ---

router.get('/:roomId/games/:globalGameId/tags', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const globalGameId = req.params.globalGameId as string;
        const tags = await RoomGameTagsService.getTagsForGame(roomId, globalGameId);
        res.json({ tags });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/:globalGameId/tags):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/games/:globalGameId/tags', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const globalGameId = req.params.globalGameId as string;
        const tag = typeof req.body?.tag === 'string' ? req.body.tag : '';
        if (!tag.trim() || tag.length > 50) {
            return res.status(400).json({ error: 'tag must be 1–50 chars' });
        }
        await RoomGameTagsService.addTag(roomId, globalGameId, tag);
        res.json({ success: true, tags: await RoomGameTagsService.getTagsForGame(roomId, globalGameId) });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/games/:globalGameId/tags):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/games/:globalGameId/tags/:tag', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const globalGameId = req.params.globalGameId as string;
        const tag = req.params.tag as string;
        await RoomGameTagsService.removeTag(roomId, globalGameId, tag);
        res.json({ success: true, tags: await RoomGameTagsService.getTagsForGame(roomId, globalGameId) });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/games/:globalGameId/tags/:tag):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/games/bulk-tag', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { globalGameIds, tag } = req.body ?? {};
        if (!Array.isArray(globalGameIds) || globalGameIds.length === 0) {
            return res.status(400).json({ error: 'globalGameIds must be a non-empty array' });
        }
        if (globalGameIds.length > 500) {
            return res.status(400).json({ error: 'globalGameIds capped at 500 per call' });
        }
        if (typeof tag !== 'string' || !tag.trim() || tag.length > 50) {
            return res.status(400).json({ error: 'tag must be 1–50 chars' });
        }
        const added = await RoomGameTagsService.bulkAddTag(roomId, globalGameIds, tag);
        res.json({ success: true, added });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/games/bulk-tag):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/games/bulk-untag', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { globalGameIds, tag } = req.body ?? {};
        if (!Array.isArray(globalGameIds) || globalGameIds.length === 0) {
            return res.status(400).json({ error: 'globalGameIds must be a non-empty array' });
        }
        if (globalGameIds.length > 500) {
            return res.status(400).json({ error: 'globalGameIds capped at 500 per call' });
        }
        if (typeof tag !== 'string' || !tag.trim()) {
            return res.status(400).json({ error: 'tag is required' });
        }
        const removed = await RoomGameTagsService.bulkRemoveTag(roomId, globalGameIds, tag);
        res.json({ success: true, removed });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/games/bulk-untag):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ---------------------------------------------------------------------------
// v2.5.0 — per-room game-library proposal flow (replaces the legacy
// "Import VPS" / "Import Wizard" buttons; those duplicate global catalogue work).
//
// Add-Game UX: type a name → /proposals returns dedup matches (exact + possible)
// → /submit_to_global files a pending `global_games` row that names the room.
// GET /proposals lists the room's own. All three, and the CSV import, go
// through `GameProposalService` (C20.1).
// ---------------------------------------------------------------------------

/**
 * POST /:roomId/game_library/proposals — read-only dedup preview.
 * Returns { exact, possible } so the FE can render an "is this it?" / "did you
 * mean one of these?" UI. Each carries its `status`: a match may be a proposal
 * still waiting for approval, which is not "already in the catalogue".
 */
router.post('/:roomId/game_library/proposals', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(GameProposalSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const input = validationResult.data;
        const platforms = resolveProposalPlatforms(input.platforms, input.type);
        if (!platforms.ok) return res.status(400).json({ error: platforms.error });
        res.json(await GameProposalService.check(req.params.roomId as string, input));
    } catch (error) {
        logError('API Error (POST rooms/:roomId/game_library/proposals):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** GET /:roomId/game_library/proposals — this room's proposals that wait for approval or were turned down. */
router.get('/:roomId/game_library/proposals', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        res.json({ proposals: await GameProposalService.listForRoom(req.params.roomId as string) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game_library/proposals):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Add a game (C20.2.1) ---------------------------------------------------
//
// One flow for a room admin: search four places at once, pick, done. A video
// or arcade game is usable at once; pinball keeps the proposal routes above.
// Rules: AddGameService. Every write here is on the `game_library` activity
// pattern, and `recordGameAdded` writes the row in plain words plus the audit
// entry (the shared catalogue changed, not only this room).

function addGameActor(req: Request): string | null {
    return req.user?.discordId || req.user?.username || null;
}

async function recordGameAdded(req: Request, how: string, result: AddOutcome): Promise<void> {
    const roomId = req.params.roomId as string;
    const what = result.outcome === 'added' ? 'Added' : result.outcome === 'released' ? 'Started using' : 'Picked';
    void ActivityLogService.record({
        roomId, category: 'admin', eventType: 'admin_action',
        gameName: result.game.name,
        summary: `${what} "${result.game.name}" (${how}) in Add a game`,
        details: { globalGameId: result.game.id, how, outcome: result.outcome, inReview: result.game.in_review },
    });
    if (result.outcome === 'existing' && result.picture !== 'used') return;
    await AuditService.log({
        actor: addGameActor(req) || req.user?.localAdminId || 'admin',
        action: 'catalogue.room_add_game',
        target_type: 'global_game',
        target_id: result.game.id,
        details: JSON.stringify({ roomId, how, name: result.game.name, type: result.game.type, outcome: result.outcome, picture: result.picture }),
        ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
        correlation_id: req.correlationId || '',
    });
}

/** A refusal the page can show as is; false when the error is not one. */
function answerAddGameError(error: unknown, res: Response): boolean {
    if (error instanceof AddGameError) {
        res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
        return true;
    }
    if (error instanceof NotAnImageError) {
        res.status(400).json({ error: error.message, code: 'NOT_AN_IMAGE' });
        return true;
    }
    return false;
}

/**
 * GET /:roomId/game_library/add/search?q=&source= - where a title exists.
 * `groups` has one entry per place, each with its own state, so a list that is
 * not set up or does not answer never empties the others. With `source` only
 * that place is asked: the page sends one request per place, so a slow one does
 * not hold back the rest on screen either.
 */
router.get('/:roomId/game_library/add/search', addGameSearchLimiter, requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const source = typeof req.query.source === 'string' ? req.query.source : '';
        if (source && !(ADD_GAME_GROUPS as readonly string[]).includes(source)) {
            return res.status(400).json({ error: 'Unknown list' });
        }
        const groups = source
            ? [await AddGameService.searchGroup(source as AddGameGroup, q)]
            : await AddGameService.search(q);
        res.json({ groups });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game_library/add/search):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** POST /:roomId/game_library/add - the game picked in that search, usable at once. Multipart when a `picture` comes along. */
router.post(
    '/:roomId/game_library/add',
    writeLimiter, requireAuth, requireRoomAccess('roomId'), requireNotBanned,
    withUploadErrors(roomAssetUpload.single('picture')),
    async (req, res) => {
        try {
            const body = validate(AddGameSchema, req.body ?? {});
            if ('error' in body) return res.status(400).json({ error: body.error });
            const { source, key, title, raPictureKey } = body.data;
            const result = await AddGameService.addFromSource({
                source, key, title: title ?? null, raPictureKey: raPictureKey || null,
                roomId: req.params.roomId as string,
                actor: addGameActor(req),
                unlimited: req.user?.role === 'super_admin',
                picture: req.file?.buffer ?? null,
            });
            const how = { catalogue: 'from the Arcaid library', arcade: 'from the arcade list', ra: 'from RetroAchievements', igdb: 'from IGDB' }[source];
            await recordGameAdded(req, how, result);
            res.status(result.outcome === 'added' ? 201 : 200).json(result);
        } catch (error) {
            if (answerAddGameError(error, res)) return;
            logError('API Error (POST rooms/:roomId/game_library/add):', error);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    },
);

/** POST /:roomId/game_library/add/by-hand - a video or arcade game no list has: usable at once, listed for review. */
router.post(
    '/:roomId/game_library/add/by-hand',
    writeLimiter, requireAuth, requireRoomAccess('roomId'), requireNotBanned,
    withUploadErrors(roomAssetUpload.single('picture')),
    async (req, res) => {
        try {
            const body = validate(AddGameByHandSchema, req.body ?? {});
            if ('error' in body) return res.status(400).json({ error: body.error });
            const result = await AddGameService.addByHand({
                roomId: req.params.roomId as string,
                actor: addGameActor(req),
                unlimited: req.user?.role === 'super_admin',
                ...body.data,
                platforms: body.data.platforms ?? [],
                picture: req.file?.buffer ?? null,
            });
            await recordGameAdded(req, 'typed in by hand', result);
            res.status(201).json(result);
        } catch (error) {
            if (answerAddGameError(error, res)) return;
            logError('API Error (POST rooms/:roomId/game_library/add/by-hand):', error);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    },
);

/**
 * POST /:roomId/game_library/submit_to_global — create a pending global_games
 * row. Once approved by a super-admin via /admin/catalogue/approvals, the
 * game appears in every room's library (which is now the catalogue).
 *
 * Returns 409 when an exact catalogue match exists — the proposal preview
 * should have caught this, but we re-check server-side as defense in depth.
 */
router.post('/:roomId/game_library/submit_to_global', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(GameProposalSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const submittedByUserId = req.user?.discordId || req.user?.username || null;
        const result = await GameProposalService.submit(req.params.roomId as string, submittedByUserId, validationResult.data);
        if (!result.ok) {
            return result.reason === 'match'
                ? res.status(409).json({ error: result.error, exact: result.exact })
                : res.status(400).json({ error: result.error });
        }
        res.status(201).json({ ok: true, gameName: result.name, globalGameId: result.id, status: 'pending' });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/game_library/submit_to_global):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * POST /:roomId/game_library/import-csv-preview — read-only categorisation
 * of a parsed CSV. Bins each row into one of:
 *   - auto_link:    exact match found → already in catalogue, nothing to commit
 *   - auto_submit:  no match at all   → commit will submit_to_global
 *   - needs_review: possible matches  → user picks per-row in the UI
 *   - waiting:      already proposed and waiting for approval → nothing to commit
 *   - refused:      cannot be imported (an unknown platform, a game that was
 *                   turned down); `error` says why
 *
 * Client-side parsing pattern: the FE parses CSV in-browser and posts JSON.
 * The FE holds the preview response in memory and replays the array on
 * commit — no server-side ephemeral session storage needed.
 */
router.post('/:roomId/game_library/import-csv-preview', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(ImportCsvPreviewSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const roomId = req.params.roomId as string;

        type Bucket = 'auto_link' | 'auto_submit' | 'needs_review' | 'waiting' | 'refused';
        const rows = await Promise.all(validationResult.data.games.map(async (input, index) => {
            const candidates = await GameProposalService.check(roomId, input);
            const platforms = resolveProposalPlatforms(input.platforms, input.type);
            let bucket: Bucket;
            let suggestedDecision: 'submit_to_global' | null = null;
            let error: string | undefined;
            if (candidates.exact?.status === 'pending') {
                bucket = 'waiting';
            } else if (candidates.exact?.status === 'rejected') {
                bucket = 'refused';
                error = matchRefusal(candidates.exact);
            } else if (candidates.exact) {
                bucket = 'auto_link';
            } else if (!platforms.ok) {
                bucket = 'refused';
                error = platforms.error;
            } else if (candidates.possible.length === 0) {
                bucket = 'auto_submit';
                suggestedDecision = 'submit_to_global';
            } else {
                bucket = 'needs_review';
            }
            return { index, input, candidates, bucket, suggestedDecision, error };
        }));

        const summary = {
            auto_link:    rows.filter(r => r.bucket === 'auto_link').length,
            auto_submit:  rows.filter(r => r.bucket === 'auto_submit').length,
            needs_review: rows.filter(r => r.bucket === 'needs_review').length,
            waiting:      rows.filter(r => r.bucket === 'waiting').length,
            refused:      rows.filter(r => r.bucket === 'refused').length,
            total:        rows.length,
        };

        res.json({ rows, summary });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/game_library/import-csv-preview):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * POST /:roomId/game_library/import-csv-commit — applies submit_to_global
 * decisions from the preview UI. Auto_link rows (already in catalogue) are
 * skipped client-side; only pending submissions reach this handler.
 *
 * Per-row best-effort: a single bad row doesn't roll back the others.
 * Returns aggregate counts plus a per-row error list when any rows failed,
 * so the FE can offer a "retry just the failures" UX. If a candidate appears
 * in the catalogue between preview and commit (race with another admin), we
 * skip the row instead of creating a duplicate pending entry.
 */
router.post('/:roomId/game_library/import-csv-commit', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(ImportCsvCommitSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const roomId = req.params.roomId as string;
        const submittedByUserId = req.user?.discordId || req.user?.username || null;

        const counts = { submitted_pending: 0, skipped: 0, errors: 0 };
        const errors: Array<{ index: number; error: string }> = [];

        for (let i = 0; i < validationResult.data.games.length; i++) {
            try {
                // `submit` re-checks for a match: one that appeared since the
                // preview (another admin's submission) is skipped, not filed twice.
                const result = await GameProposalService.submit(roomId, submittedByUserId, validationResult.data.games[i]!.input);
                if (result.ok) counts.submitted_pending++;
                else if (result.reason === 'match') counts.skipped++;
                else {
                    counts.errors++;
                    errors.push({ index: i, error: result.error });
                }
            } catch (err) {
                counts.errors++;
                errors.push({ index: i, error: (err as Error).message });
            }
        }

        res.json({ ok: counts.errors === 0, counts, errors: errors.length ? errors : undefined });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/game_library/import-csv-commit):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ---------------------------------------------------------------------------
// S23.4 — bulk historical score import (preview → commit).
//
// Shape copies the game-CSV importer above: the FE parses the file in-browser
// with PapaParse and posts JSON; the preview response is held in browser memory
// and replayed on commit. No server-side ephemeral session.
//
// Deliberate NON-behaviours (S23.4 rulings). These rows are historical
// all-time scores an admin is backfilling, not live submissions:
//   - `source='community'`. `score_history.source` has a CHECK constraint of
//     ('tournament','community','sync'); adding a fourth value means rebuilding
//     the biggest table in the DB. 'sync' is wrong because doctrine forces
//     engine/device to 'unknown' for synced rows (ADR 0016 P2) while CSV rows
//     carry real admin-supplied provenance. 'community' = "recorded outside a
//     tournament window", which is exactly what these are.
//   - NO tournament linkage (`submitted_during_tournament_id` stays NULL via
//     `skipTournamentLink`) — otherwise a backfill would silently land on
//     whatever tournament happens to be running right now.
//   - NO Global Scoreboard fan-out. Rows are names, not authenticated users, so
//     `submitted_by_user_id` is NULL; `fanOutFromRoomSubmission`'s guest gate
//     would drop them anyway, but the import path never calls it at all.
//   - NO iScored sync, NO lobby-feed events, NO score toasts — a bulk import
//     must not spam the feed. One `leaderboard:updated` for the room at the
//     end instead.
//   - NO card. An old score belongs to no running or finished card of the same
//     table, so it gets no game id and no `submissions` row, which is where the
//     rotation close takes its winner from (B49).
// ---------------------------------------------------------------------------

type ScoreImportBucket = 'ok' | 'needs_review' | 'error';

/**
 * Shared per-row resolution for the two routes below. Resolves the game against
 * the global catalogue (which IS the room library, ADR 0007), validates the
 * engine/device pair against that game's scope in this room, and parses the
 * date. Returns the bucket plus everything the commit loop needs.
 */
async function resolveScoreImportRow(roomId: string, raw: unknown): Promise<{
    bucket: ScoreImportBucket;
    error?: string;
    /** Populated for 'ok' rows. */
    resolved?: {
        gameName: string;
        globalGameId: string;
        playerName: string;
        score: number;
        createdAt: string | null;
        engine: string;
        device: string;
        platform: string | null;
        photoUrl: string | null;
    };
    /** Populated for 'needs_review' — the ambiguous catalogue candidates. */
    candidates?: Array<{ id: string; name: string; manufacturer: string | null; year: number | null }>;
}> {
    const parsed = ScoreImportRowSchema.safeParse(raw);
    if (!parsed.success) {
        return { bucket: 'error', error: parsed.error.issues[0]?.message || 'Invalid row' };
    }
    const input = parsed.data;

    const db = await getDatabase();
    const matches = await db.all(
        `SELECT id, name, manufacturer, year FROM global_games
         WHERE LOWER(name) = LOWER(?) AND status = 'approved'
         ORDER BY created_at ASC`,
        input.game_name.trim(),
    );
    if (matches.length === 0) {
        return { bucket: 'error', error: `No catalogue game named "${input.game_name}"` };
    }
    if (matches.length > 1) {
        // The composite identity index lets same-name games from different
        // manufacturers/years coexist (ADR 0004), so a bare name can be
        // genuinely ambiguous. The admin disambiguates in the UI.
        return { bucket: 'needs_review', candidates: matches, error: 'Multiple catalogue games share this name' };
    }
    const game = matches[0]!;

    const { ScoreProvenanceService } = await import('../../services/ScoreProvenanceService.js');
    const scope = await ScoreProvenanceService.resolveForRoomGame(roomId, game.name);
    const provenance = ScoreProvenanceService.validate(scope, input.engine, input.device);
    if (!provenance.ok) return { bucket: 'error', error: provenance.error };

    let createdAt: string | null = null;
    if (input.date && input.date.trim()) {
        const d = new Date(input.date.trim());
        if (Number.isNaN(d.getTime())) {
            return { bucket: 'error', error: `Unparseable date "${input.date}"` };
        }
        createdAt = d.toISOString();
    }

    return {
        bucket: 'ok',
        resolved: {
            gameName: game.name,
            globalGameId: game.id,
            playerName: input.player_name.trim(),
            score: input.score,
            createdAt,
            engine: provenance.engine,
            device: provenance.device,
            platform: provenance.platform,
            photoUrl: input.photo_url?.trim() || null,
        },
    };
}

/**
 * POST /:roomId/scores/import-csv-preview — read-only binning of parsed rows.
 * Nothing is written. `needs_review` means the game name matched more than one
 * catalogue entry; `error` means the row can't be imported as written.
 */
router.post('/:roomId/scores/import-csv-preview', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(ScoreImportPreviewSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const roomId = req.params.roomId as string;

        const rows = [];
        for (let i = 0; i < validationResult.data.rows.length; i++) {
            const outcome = await resolveScoreImportRow(roomId, validationResult.data.rows[i]);
            rows.push({ index: i, input: validationResult.data.rows[i], ...outcome });
        }

        const summary = {
            ok: rows.filter(r => r.bucket === 'ok').length,
            needs_review: rows.filter(r => r.bucket === 'needs_review').length,
            error: rows.filter(r => r.bucket === 'error').length,
            total: rows.length,
        };
        res.json({ rows, summary });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/scores/import-csv-preview):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * POST /:roomId/scores/import-csv-commit — writes the rows.
 *
 * Drift guard: rather than the identity-preview `previewHash` 409 pattern, this
 * re-resolves every row server-side at commit time (the same discipline the
 * game-CSV commit uses). Cheaper to reason about, and a row that went ambiguous
 * or invalid since the preview is reported per-row instead of failing the batch.
 *
 * Per-row best-effort: one bad row doesn't roll back the others.
 */
router.post('/:roomId/scores/import-csv-commit', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(ScoreImportCommitSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const roomId = req.params.roomId as string;
        const actor = req.user?.discordId || req.user?.username || 'admin';

        const db = await getDatabase();
        const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');

        const counts = { imported: 0, skipped: 0, errors: 0 };
        const errors: Array<{ index: number; error: string }> = [];

        for (let i = 0; i < validationResult.data.rows.length; i++) {
            try {
                const outcome = await resolveScoreImportRow(roomId, validationResult.data.rows[i]);
                if (outcome.bucket !== 'ok' || !outcome.resolved) {
                    counts.skipped++;
                    errors.push({ index: i, error: outcome.error || 'Row not importable' });
                    continue;
                }
                const r = outcome.resolved;

                const historyId = await ScoreHistoryService.log({
                    gameName: r.gameName,
                    gameRoomId: roomId,
                    username: r.playerName,
                    score: r.score,
                    photoUrl: r.photoUrl ?? undefined,
                    source: 'community',
                    // Historical backfill — never attach to a live tournament.
                    skipTournamentLink: true,
                    // C23.4.4: the exact catalogue game the import resolved.
                    globalGameId: r.globalGameId,
                    anonymousName: r.playerName,
                    platform: r.platform,
                    engine: r.engine,
                    device: r.device,
                });

                // Backdating: ScoreHistoryService.log always stamps
                // created_at = now. When the CSV supplied a date, correct the
                // row we just wrote so the history reads chronologically. No id
                // = already imported, and nothing else may be re-dated.
                if (r.createdAt && historyId !== null) {
                    await db.run('UPDATE score_history SET created_at = ? WHERE id = ?', r.createdAt, historyId);
                }

                counts.imported++;
            } catch (err) {
                counts.errors++;
                errors.push({ index: i, error: (err as Error).message });
            }
        }

        // One broadcast for the room (no per-row toasts — see the block
        // comment above).
        if (counts.imported > 0) {
            const { emitLeaderboardUpdated } = await import('../websocket.js');
            emitLeaderboardUpdated(roomId, { gameId: '' });
        }

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor,
            action: 'scores_bulk_imported',
            target_type: 'game_room',
            target_id: roomId,
            details: JSON.stringify({
                submitted: validationResult.data.rows.length,
                imported: counts.imported,
                skipped: counts.skipped,
                errors: counts.errors,
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        logInfo(`Bulk score import for room ${roomId} by ${actor}: ${counts.imported} imported, ${counts.skipped} skipped, ${counts.errors} errors`);
        res.json({ ok: counts.errors === 0 && counts.skipped === 0, counts, errors: errors.length ? errors : undefined });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/scores/import-csv-commit):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Ratings
// v2.86.0 — room-scoped (migration 139): a game's rating aggregate no longer
// bleeds across rooms sharing a name. Reads stay open; "your rating"
// personalization prefers the Bearer token's identity (votes are keyed on
// discordId now), falling back to x-user-id for tokenless callers — without
// the token path, a Discord-authed admin rating from the library page (whose
// api.ts client sends the admin token + an anon uuid) would never see their
// own stars again after a reload.
router.get('/:roomId/ratings', optionalDiscordUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const userId = req.user?.discordId || (req.headers['x-user-id'] as string) || '';
        res.json(await RatingService.getAllRatings(roomId, userId || undefined));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ratings):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// C2 - every rating a player has given in this room (ratings are public and
// carry the rater's name). MUST stay registered BEFORE `/ratings/:gameName`,
// or Express matches "by-user" as a game name.
router.get('/:roomId/ratings/by-user/:userId', async (req, res) => {
    try {
        const ratings = await RatingService.getRatingsByUser(req.params.roomId as string, req.params.userId as string);
        res.json({ ratings });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ratings/by-user/:userId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// C23.4.2 - the server decides which catalogue game a room's game is
// (`ratingGameFor`). `gameId` only says which of the ROOM's games is meant, for
// a score card whose name another tournament's game shares.
router.get('/:roomId/ratings/:gameName', optionalDiscordUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameName = req.params.gameName as string;
        const userId = req.user?.discordId || (req.headers['x-user-id'] as string) || '';
        const gameId = typeof req.query.gameId === 'string' ? req.query.gameId : null;
        const info = await RatingService.getGameRating(roomId, gameName, userId || undefined, gameId);
        res.json(info);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/ratings/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.86.0 — requires Discord login; voter is the token's discordId, not the
// client-supplied x-user-id (which made rating ballot-stuffing trivial —
// clear localStorage, vote again).
router.post('/:roomId/ratings/:gameName', guestContentLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameName = req.params.gameName as string;
        const userId = req.user!.discordId!;
        const rating = Number(req.body?.rating);
        if (!rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be 1-5' });
        // C2.2 - optional platform ('' = the table in general, else a
        // canonical engine id); only a catalogue table can take one.
        const platform = normalizeRatingPlatform(req.body?.platform);
        if (platform === null) return res.status(400).json({ error: 'PLATFORM_INVALID' });
        const gameId = typeof req.body?.gameId === 'string' ? req.body.gameId : null;
        await RatingService.setRating(roomId, gameName, userId, rating, platform, gameId);
        const info = await RatingService.getGameRating(roomId, gameName, userId, gameId);
        res.json(info);
    } catch (error) {
        if (error instanceof PlatformUnsupportedError) return res.status(400).json({ error: 'PLATFORM_UNSUPPORTED' });
        logError('API Error (POST rooms/:roomId/ratings/:gameName):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Dashboard
router.get('/:roomId/dashboard', async (req, res) => {
    try {
        const data = await getDashboardData(req.params.roomId as string);
        res.json(data);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/dashboard):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * One History row per run, decorated for the list:
 * - v2.238.0 (B24): the winner is the run board's rank 1, the same board the
 *   run's card showed, with the name resolved at read (it used to be the best
 *   `submissions` row under its raw iScored name). `winner_name` is the label;
 *   `winner_username` stays the routing key for `/players/:name`.
 * - v2.240.0 (B25): the table's art and the winner's avatar.
 * - v2.241.0 (B26): with `withStandings`, the run's whole final board
 *   (`standings`, rank 1 first), for the run cards.
 */
async function decorateRuns(
    rows: Array<Record<string, unknown> & { game_id: string }>,
    withStandings: boolean,
) {
    const { LeaderboardService } = await import('../../services/LeaderboardService.js');
    const { GameArtService } = await import('../../services/GameArtService.js');
    const ids = rows.map(r => r.game_id);
    const [summaries, boards, art] = await Promise.all([
        withStandings ? Promise.resolve(null) : LeaderboardService.getRunSummaries(ids),
        withStandings ? LeaderboardService.getRunStandings(ids) : Promise.resolve(null),
        GameArtService.artForGames(rows.map(r => ({ name: r.game_name as string, gameId: r.game_id }))),
    ]);
    return rows.map((row, i) => {
        const board = boards?.get(row.game_id) ?? null;
        const summary = summaries?.get(row.game_id) ?? null;
        const winner = board ? (board[0] ?? null) : (summary?.winner ?? null);
        return {
            ...row,
            image_url: art[i] ?? null,
            winner_name: winner ? (winner.display_name ?? winner.iscored_username) : null,
            winner_username: winner?.iscored_username ?? null,
            winner_score: winner?.score ?? null,
            winner_discord_user_id: winner?.discord_user_id ?? null,
            winner_avatar_hash: winner?.avatar_hash ?? null,
            winner_avatar_url: winner?.avatar_url ?? null,
            players: board ? board.length : (summary?.players ?? 0),
            ...(board ? {
                standings: board.map(e => ({
                    rank: e.rank,
                    iscored_username: e.iscored_username,
                    display_name: e.display_name ?? null,
                    score: e.score,
                    discord_user_id: e.discord_user_id,
                    avatar_hash: e.avatar_hash ?? null,
                    avatar_url: e.avatar_url ?? null,
                })),
            } : {}),
        };
    });
}

// History
router.get('/:roomId/history', async (req, res) => {
    try {
        const validationResult = validate(HistoryQuerySchema, req.query);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const { limit, tournament_id, type, run, week: weekParam, standings } = validationResult.data;
        let { page } = validationResult.data;
        const db = await getDatabase();

        const conditions: string[] = ["g.status IN ('COMPLETED', 'ARCHIVED')"];
        const params: unknown[] = [];

        // Room filter via tournament
        conditions.push('t.game_room_id = ?');
        params.push(req.params.roomId as string);

        if (tournament_id) {
            conditions.push('g.tournament_id = ?');
            params.push(tournament_id);
        }
        if (type) {
            conditions.push('t.type = ?');
            params.push(type);
        }

        const whereClause = conditions.join(' AND ');

        const countRow = await db.get(
            `SELECT COUNT(*) as total FROM games g JOIN tournaments t ON g.tournament_id = t.id WHERE ${whereClause}`,
            ...params
        );
        const total = countRow?.total ?? 0;

        // v2.241.0 (B26): WEEK mode (`?week=N`), used by the run cards on
        // History and the tournament page. Week 0 is the seven days ending at
        // the newest run in the filter (not "now", so a finished tournament's
        // first week is never empty); week N steps back N whole weeks from
        // there. `?run=` answers the week that holds that run. Page mode
        // (below) is unchanged for the admin History page.
        if (weekParam !== undefined) {
            const DAY_MS = 86_400_000;
            const jdToIso = (jd: number) => new Date((jd - 2440587.5) * DAY_MS).toISOString();
            const anchorRow = await db.get<{ jd: number | null }>(
                `SELECT MAX(julianday(g.end_date)) AS jd FROM games g JOIN tournaments t ON g.tournament_id = t.id
                 WHERE ${whereClause} AND g.end_date IS NOT NULL`,
                ...params,
            );
            const anchor = anchorRow?.jd ?? null;
            let week = weekParam;
            if (anchor !== null && run) {
                const at = await db.get<{ jd: number | null }>(
                    `SELECT julianday(g.end_date) AS jd FROM games g JOIN tournaments t ON g.tournament_id = t.id
                     WHERE ${whereClause} AND g.id = ?`,
                    ...params, run,
                );
                if (at?.jd != null) week = Math.max(0, Math.floor((anchor - at.jd) / 7));
            }
            if (anchor === null) {
                return res.json({ results: [], total, week: 0, window: null, has_newer: false, has_older: false });
            }
            const to = anchor - 7 * week;
            const from = to - 7;
            const weekRows = await db.all<Array<Record<string, unknown> & { game_id: string }>>(
                `SELECT g.id AS game_id, t.id AS tournament_id, g.name AS game_name, t.name AS tournament_name,
                        t.type AS tournament_type, g.start_date, g.end_date
                 FROM games g JOIN tournaments t ON g.tournament_id = t.id
                 WHERE ${whereClause} AND julianday(g.end_date) > ? AND julianday(g.end_date) <= ?
                 ORDER BY g.end_date DESC, g.id DESC
                 LIMIT 300`,
                ...params, from, to,
            );
            const older = await db.get(
                `SELECT 1 AS x FROM games g JOIN tournaments t ON g.tournament_id = t.id
                 WHERE ${whereClause} AND julianday(g.end_date) <= ? LIMIT 1`,
                ...params, from,
            );
            const results = await decorateRuns(weekRows, standings === '1');
            return res.json({
                results, total, week,
                window: { from: jdToIso(from), to: jdToIso(to) },
                has_newer: week > 0,
                has_older: !!older,
            });
        }

        // v2.238.0 (B24): `?run=<gameId>` (a deep link to one run) answers the
        // PAGE that holds that run, so the run is always in the list it opens.
        // The `g.id` tie-break keeps that page and every other page stable.
        if (run) {
            const at = await db.get<{ rn: number }>(
                `SELECT rn FROM (
                    SELECT g.id, ROW_NUMBER() OVER (ORDER BY g.end_date DESC, g.id DESC) AS rn
                    FROM games g JOIN tournaments t ON g.tournament_id = t.id
                    WHERE ${whereClause}
                ) WHERE id = ?`,
                ...params, run,
            );
            if (at) page = Math.ceil(at.rn / limit);
        }
        const offset = (page - 1) * limit;

        const rows = await db.all<Array<Record<string, unknown> & { game_id: string }>>(
            `SELECT
                g.id AS game_id,
                t.id AS tournament_id,
                g.name AS game_name,
                t.name AS tournament_name,
                t.type AS tournament_type,
                g.start_date,
                g.end_date
            FROM games g
            JOIN tournaments t ON g.tournament_id = t.id
            WHERE ${whereClause}
            ORDER BY g.end_date DESC, g.id DESC
            LIMIT ? OFFSET ?`,
            ...params, limit, offset
        );

        const results = await decorateRuns(rows, standings === '1');
        res.json({ results, total, page, limit });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/history):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Per-tournament score boards (public) — every score submitted DURING one
// tournament, one board per game it featured. Backs `/:slug/tournaments/:id`,
// the click-through target of each History row. See TournamentScoresService for
// why this keys on `submitted_during_tournament_id` and never joins `games` on
// `score_history.game_id`.
router.get('/:roomId/tournaments/:tournamentId/scores', async (req, res) => {
    try {
        const data = await TournamentScoresService.getTournamentScores(
            req.params.roomId as string,
            req.params.tournamentId as string,
        );
        // Missing and wrong-room are the same 404 — a tournament id must not be
        // probeable from a room it doesn't belong to.
        if (!data) return res.status(404).json({ error: 'Tournament not found' });
        res.json(data);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/tournaments/:tournamentId/scores):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Auth + room access endpoints ---

// Settings (room-scoped)
router.get('/:roomId/settings', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const settings = await GameRoomSettingsService.getAll(req.params.roomId as string);
        const { maskEncryptedValues } = await import('../../utils/secrets.js');
        res.json(maskEncryptedValues(settings));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/settings):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/settings', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(SettingsSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const roomId = req.params.roomId as string;
        // Room default timezone: refuse a non-IANA value at save time (an
        // empty value clears the setting and falls back to BOT_TIMEZONE).
        const tzChanged = Object.prototype.hasOwnProperty.call(validationResult.data, ROOM_TIMEZONE_KEY);
        if (tzChanged) {
            const tz = (validationResult.data[ROOM_TIMEZONE_KEY] ?? '').trim();
            if (tz !== '' && !isValidTimeZone(tz)) {
                return res.status(400).json({ error: `'${tz}' is not a valid IANA timezone.`, code: 'ROOM_TIMEZONE_INVALID' });
            }
            validationResult.data[ROOM_TIMEZONE_KEY] = tz;
        }
        // G29 (v2.264.0): the carpet floor switch is 'on' or 'off' (an empty
        // value clears it, which reads as on). Anything else is refused.
        if (Object.prototype.hasOwnProperty.call(validationResult.data, UI_FLOOR_KEY)) {
            const floor = (validationResult.data[UI_FLOOR_KEY] ?? '').trim();
            if (floor !== '' && !isFloorChoice(floor)) {
                return res.status(400).json({ error: `'${floor}' is not a carpet floor value ('on' or 'off').`, code: 'UI_FLOOR_INVALID' });
            }
            validationResult.data[UI_FLOOR_KEY] = floor;
        }
        // v2.217.0 (E7): the slash-command policy is re-serialized through its
        // parser so garbage never lands in the DB ('' = nothing restricted,
        // which removes the row).
        if (Object.prototype.hasOwnProperty.call(validationResult.data, DISCORD_COMMAND_POLICY_KEY)) {
            validationResult.data[DISCORD_COMMAND_POLICY_KEY] =
                serializeCommandPolicy(validationResult.data[DISCORD_COMMAND_POLICY_KEY]);
        }
        // v2.221.0 (E8): per-kind announcement channels, same treatment.
        if (Object.prototype.hasOwnProperty.call(validationResult.data, DISCORD_ANNOUNCE_ROUTES_KEY)) {
            validationResult.data[DISCORD_ANNOUNCE_ROUTES_KEY] =
                serializeAnnounceRoutes(validationResult.data[DISCORD_ANNOUNCE_ROUTES_KEY]);
        }
        // The chat-response checklist, re-serialized through its parser ('' =
        // nothing narrowed, which removes the row).
        if (Object.prototype.hasOwnProperty.call(validationResult.data, CHAT_RESPONSES_SELECTION_KEY)) {
            validationResult.data[CHAT_RESPONSES_SELECTION_KEY] =
                serializeChatSelection(validationResult.data[CHAT_RESPONSES_SELECTION_KEY]);
        }
        // v2.225.0 (E13): top-score posts' cutoff, clamped through its parser.
        if (Object.prototype.hasOwnProperty.call(validationResult.data, DISCORD_SCORE_POSTS_TOP_N_KEY)) {
            validationResult.data[DISCORD_SCORE_POSTS_TOP_N_KEY] =
                serializeScorePostsTopN(validationResult.data[DISCORD_SCORE_POSTS_TOP_N_KEY]);
        }
        // G15 (v2.228.0): the stored values BEFORE the save, so the activity
        // row records only what actually changed. A read failure must not
        // fail the save; the row then falls back to the keys sent.
        let settingsBefore: Record<string, string> | null = null;
        try {
            settingsBefore = await GameRoomSettingsService.getAll(roomId);
        } catch (err) {
            logError('Activity diff: reading room settings before save failed:', err);
        }
        await GameRoomSettingsService.saveMany(roomId, validationResult.data);

        // "Listed on Arcaid" is the room's only listing switch; is_public follows it.
        if (Object.prototype.hasOwnProperty.call(validationResult.data, 'ROOM_LISTED')) {
            await GameRoomService.syncPublicFromListed(roomId, validationResult.data.ROOM_LISTED);
        }

        // A room-zone change moves every cron of this room's tournaments that
        // carry no zone of their own - re-register them (the same reload a
        // tournament save does). A reload failure must not fail the save.
        if (tzChanged) {
            try {
                const { Scheduler } = await import('../../engine/Scheduler.js');
                await Scheduler.getInstance().reload();
            } catch (err) {
                logError('Scheduler reload after ROOM_TIMEZONE change failed:', err);
            }
        }

        // G15 (v2.228.0, ADR 0037 §10): the activity row is the changed keys
        // with before/after values; a secret records "changed", never a value.
        // A save that changed nothing writes no activity row (the audit row
        // below still records the request).
        if (settingsBefore) {
            const changes = diffSettings(settingsBefore, validationResult.data, { toggleDefaultsOn: ROOM_TOGGLES_DEFAULT_ON });
            if (changes.length > 0) {
                const what = describeChanges(changes, 'setting');
                void ActivityLogService.record({
                    roomId, category: 'admin', eventType: 'settings_change',
                    summary: what.charAt(0).toUpperCase() + what.slice(1),
                    details: { changes },
                });
            } else {
                ActivityLogService.suppressAdminRow();
            }
        } else {
            void ActivityLogService.record({
                roomId, category: 'admin', eventType: 'settings_change',
                summary: `Settings saved: ${Object.keys(validationResult.data).join(', ')}`,
                details: { keys: Object.keys(validationResult.data) },
            });
        }

        // Explicit audit write — auditMiddleware does NOT fire on router
        // routes. Room settings can include secrets (ENCRYPTED_SETTING_KEYS,
        // e.g. ISCORED_PASSWORD) — log the KEYS changed only, never the
        // values, mirroring the global /admin/settings doctrine.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'room.settings_update',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ keys: Object.keys(validationResult.data) }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        // Live-apply across the room (kiosk on the wall, open public
        // scoreboards, other admins). Fire-and-forget: a socket failure must
        // never fail a save that already committed.
        try {
            const { emitSettingsUpdated } = await import('../websocket.js');
            emitSettingsUpdated(roomId);
        } catch { /* socket optional */ }

        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/settings):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Tournaments
router.get('/:roomId/tournaments', async (req, res) => {
    try {
        const rows = await TournamentService.getAll(req.params.roomId as string);
        // v2.135.0: event rows carry their rounds inline so the admin list can
        // render state without an N+1 fetch per tournament. Rotation rows are
        // returned exactly as before - no `rounds` key at all, so nothing that
        // consumes this endpoint today sees a change.
        const events = rows.filter((r: any) => r.format === 'event');
        if (events.length > 0) {
            const byId = new Map(await Promise.all(
                events.map(async (r: any) => [r.id, await EventService.getRounds(r.id)] as const),
            ));
            // B36 — the readable address of each event (`EventSlugService`).
            const slugs = await EventSlugService.forRoom(req.params.roomId as string);
            for (const row of events) {
                (row as any).rounds = byId.get(row.id) ?? [];
                (row as any).event_slug = slugs.get(row.id) ?? row.id;
            }
        }
        // Season / Pick by poll — a compact `season` sub-object so the
        // scoreboard can decide whether to render the poll card without a
        // second round trip. Built for a Season OR a poll-picked tournament
        // (ADR 0026); every other row gets no `season` key at all.
        for (const row of rows as any[]) {
            if (row.season_table_count == null && !row.poll_picks) continue;
            row.season = await SeasonPollService.listSummary(row as SeasonTournamentRow);
        }
        res.json(rows);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/tournaments):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Refusal body when a round names a game the catalogue does not have, or one
 * that several catalogue games share with nothing to say which (v2.339.0), else
 * null. On success the rounds are rewritten IN PLACE to the catalogue's
 * spelling, so the save stores the canonical name.
 */
async function roundGamesRefusal(
    tournamentId: string | null, roomId: string,
    event: { rounds: EventRoundInput[] },
): Promise<{ error: string; code: string; games: string[] } | null> {
    const { rounds, missing, shared } = await EventService.checkRoundGames(tournamentId, event.rounds, roomId);
    if (missing.length > 0) {
        const list = missing.map(n => `"${n}"`).join(', ');
        return {
            error: `${list} ${missing.length === 1 ? 'is' : 'are'} not in the game catalogue. Pick each round's game from the list as you type (AtGames' own tables often end in "(Pinball)").`,
            code: 'GAME_NOT_IN_CATALOGUE',
            games: missing,
        };
    }
    if (shared.length > 0) {
        // One sentence per name, with the rounds it is in.
        const names = [...new Set(shared.map(s => s.gameName))];
        const where = names.map(n => {
            const nos = [...new Set(shared.filter(s => s.gameName === n).map(s => s.roundNo))];
            return `"${n}" (round ${nos.join(', ')})`;
        }).join(', ');
        return {
            error: `More than one game is called ${where}. Choose which one you mean under the table's name, then save again.`,
            code: 'GAME_NAME_SHARED',
            games: names,
        };
    }
    event.rounds = rounds;
    return null;
}

router.post('/:roomId/tournaments', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(CreateTournamentSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const data = { ...validationResult.data, game_room_id: req.params.roomId as string };
        // v2.233.0 (A34): every round must be a catalogue game, checked before
        // anything is written.
        if (data.format === 'event' && data.event?.rounds) {
            const refusal = await roundGamesRefusal(null, data.game_room_id, data.event);
            if (refusal) return res.status(400).json(refusal);
        }
        try {
            await TournamentService.create(data);
        } catch (err) {
            if (err instanceof SeasonConfigError) return res.status(400).json({ error: err.message, code: err.code });
            throw err;
        }

        // v2.135.0 (ADR 0017) — an event's rounds and window config live in
        // EventService, which also FLIPS `format` to 'event'. Ordering matters:
        // the tournament row must exist before rounds can reference it.
        //
        // If the round config is rejected, the half-made rotation tournament is
        // rolled back by hand — it was never what the admin asked for, and
        // leaving it behind would put a cron-less, round-less row in their list.
        if (data.format === 'event') {
            try {
                await EventService.createOrUpdateEvent(data.id, data.event!);
            } catch (err) {
                await TournamentService.delete(data.id).catch(() => {});
                if (err instanceof EventConfigError) {
                    return res.status(400).json({ error: err.message, code: err.code });
                }
                throw err;
            }
        }

        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();
        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/tournaments):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/:roomId/tournaments/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(UpdateTournamentSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const data = { ...validationResult.data, game_room_id: req.params.roomId as string };
        // G15 (v2.228.0): the tournament as stored before the edit, for the
        // activity row's changed-fields diff. Never fails the edit.
        const tournamentBefore = await tournamentSnapshotForDiff(req.params.id as string).catch(() => null);
        // v2.233.0 (A34): before the tournament row is touched, so a refused
        // round leaves the whole edit unsaved.
        if (data.format === 'event' && data.event?.rounds) {
            const refusal = await roundGamesRefusal(req.params.id as string, data.game_room_id, data.event);
            if (refusal) return res.status(400).json(refusal);
        }
        try {
            await TournamentService.update(req.params.id as string, data);
        } catch (err) {
            if (err instanceof SeasonConfigError) return res.status(400).json({ error: err.message, code: err.code });
            if (err instanceof TournamentFormatLockedError) return res.status(409).json({ error: err.message, code: err.code });
            throw err;
        }

        // Unlike POST there is nothing to roll back — the tournament already
        // existed, so a rejected round edit simply leaves it as it was.
        // `ROUND_LOCKED` (editing a round that has already started or finished)
        // is a 409, not a 400: the request was well-formed, the state refused it.
        if (data.format === 'event') {
            try {
                await EventService.createOrUpdateEvent(req.params.id as string, data.event!);
            } catch (err) {
                if (err instanceof EventConfigError) {
                    return res.status(err.code === 'ROUND_LOCKED' ? 409 : 400).json({ error: err.message, code: err.code });
                }
                throw err;
            }
        }

        // G15 (v2.228.0): only the fields that changed; an edit that changed
        // nothing writes no activity row.
        const tournamentAfter = tournamentBefore
            ? await tournamentSnapshotForDiff(req.params.id as string).catch(() => null)
            : null;
        if (tournamentBefore && tournamentAfter) {
            const changes = diffTournament(tournamentBefore, tournamentAfter);
            if (changes.length > 0) {
                void ActivityLogService.record({
                    roomId: req.params.roomId as string, category: 'admin', eventType: 'tournament_updated',
                    tournamentId: req.params.id as string,
                    summary: `Tournament edited: ${describeChanges(changes, 'field')}`,
                    details: { changes },
                });
            } else {
                ActivityLogService.suppressAdminRow();
            }
        }

        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/tournaments/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ============================================================================
// Season format (docs/season-format-plan.md §7)
//
// A Season is a rotation tournament with a season block; Pick by poll is a
// rotation method any rotation tournament may switch on (ADR 0026, v2.162.0).
// The `/season` paths are historical and serve both. Admin surfaces sit
// behind requireAuth + requireRoomAccess; every route 404s when the tournament
// is neither a season nor poll-picked in THIS room, so ids cannot be probed
// across rooms. Pause/resume are Season-only (409 otherwise). Admin
// writes are audited explicitly (auditMiddleware is not mounted — see
// src/api/auditMiddleware.ts).
// ============================================================================

async function auditSeason(req: any, action: string, targetId: string, details: Record<string, unknown>): Promise<void> {
    await AuditService.log({
        actor: req.user?.discordId || req.user?.username || req.user?.localAdminId || 'admin',
        action,
        target_type: 'tournament',
        target_id: targetId,
        details: JSON.stringify(details),
        ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
        correlation_id: req.correlationId || '',
    }).catch(() => {});
}

function seasonErrorResponse(res: any, err: unknown, label: string) {
    if (err instanceof SeasonPollError) return res.status(err.status).json({ error: err.message, code: err.code });
    logError(`API Error (${label}):`, err);
    return res.status(500).json({ error: 'Internal Server Error' });
}

// Public season summary — config, progress, paused/finished, the open poll
// (candidates + tally + my_vote when logged in), next derived poll open time.
router.get('/:roomId/tournaments/:tournamentId/season', optionalDiscordUser, async (req, res) => {
    try {
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        res.json(await SeasonPollService.publicSummary(t, req.user?.discordId ?? null));
    } catch (error) {
        return seasonErrorResponse(res, error, 'GET rooms/:roomId/tournaments/:tournamentId/season');
    }
});

// Admin poll queue.
router.get('/:roomId/tournaments/:tournamentId/season/polls', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        res.json(await SeasonPollService.adminList(t));
    } catch (error) {
        return seasonErrorResponse(res, error, 'GET rooms/:roomId/tournaments/:tournamentId/season/polls');
    }
});

// Candidate picker (plan §5.5).
router.get('/:roomId/tournaments/:tournamentId/season/candidates', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const parsed = validate(SeasonCandidatesQuerySchema, req.query);
        if ('error' in parsed) return res.status(400).json({ error: parsed.error });
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        const unplayed = parsed.data.unplayed === '1' || parsed.data.unplayed === 'true';
        const candidates = await SeasonPollService.listCandidates(t, { q: parsed.data.q, unplayed, limit: parsed.data.limit });
        res.json({ candidates });
    } catch (error) {
        return seasonErrorResponse(res, error, 'GET rooms/:roomId/tournaments/:tournamentId/season/candidates');
    }
});

// Create a draft poll. Registered BEFORE `/season/:action` so 'polls' is never read as an action.
router.post('/:roomId/tournaments/:tournamentId/season/polls', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const parsed = validate(SeasonPollCreateSchema, req.body ?? {});
        if ('error' in parsed) return res.status(400).json({ error: parsed.error });
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        const poll = await SeasonPollService.createDraft(t, parsed.data);
        await auditSeason(req, 'season.poll_create', t.id, { pollId: poll.id, slotNo: poll.slot_no, candidates: (parsed.data.candidates ?? []).map(c => c.game_name) });
        res.status(201).json({ success: true, poll });
    } catch (error) {
        return seasonErrorResponse(res, error, 'POST rooms/:roomId/tournaments/:tournamentId/season/polls');
    }
});

// Edit a poll (draft: anything; open: closes_at earlier only).
router.put('/:roomId/tournaments/:tournamentId/season/polls/:pollId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const parsed = validate(SeasonPollUpdateSchema, req.body ?? {});
        if ('error' in parsed) return res.status(400).json({ error: parsed.error });
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        // Only forward the keys the client actually sent: `undefined` means
        // "unchanged", and Zod's nullish keeps an explicit null distinct.
        const body = (req.body ?? {}) as Record<string, unknown>;
        const input: Record<string, unknown> = {};
        for (const key of ['candidates', 'question', 'opens_at', 'closes_at', 'discord_channel_id', 'tie_rule'] as const) {
            if (key in body) input[key] = (parsed.data as Record<string, unknown>)[key] ?? null;
        }
        const poll = await SeasonPollService.updatePoll(t, req.params.pollId as string, input);
        await auditSeason(req, 'season.poll_update', t.id, { pollId: poll.id, keys: Object.keys(input) });
        res.json({ success: true, poll });
    } catch (error) {
        return seasonErrorResponse(res, error, 'PUT rooms/:roomId/tournaments/:tournamentId/season/polls/:pollId');
    }
});

// Poll actions: close | cancel | repost | reorder {slot_no} | choose {position}.
router.post('/:roomId/tournaments/:tournamentId/season/polls/:pollId/:action', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        const pollId = req.params.pollId as string;
        const action = req.params.action as string;
        let poll;
        let details: Record<string, unknown> = { pollId };
        switch (action) {
            case 'close':
                poll = await SeasonPollService.closeNow(t, pollId);
                break;
            case 'cancel':
                poll = await SeasonPollService.cancelPoll(t, pollId);
                break;
            case 'repost':
                poll = await SeasonPollService.repostPoll(t, pollId);
                details = { pollId, newPollId: poll.id };
                break;
            case 'reorder': {
                const parsed = validate(SeasonPollReorderSchema, req.body ?? {});
                if ('error' in parsed) return res.status(400).json({ error: parsed.error });
                poll = await SeasonPollService.reorderPoll(t, pollId, parsed.data.slot_no);
                details = { pollId, slotNo: parsed.data.slot_no };
                break;
            }
            case 'choose': {
                const parsed = validate(SeasonPollPositionSchema, req.body ?? {});
                if ('error' in parsed) return res.status(400).json({ error: parsed.error });
                poll = await SeasonPollService.choose(t, pollId, parsed.data.position, new Date(), adminActor(req));
                details = { pollId, position: parsed.data.position, game: poll.result_game_name };
                break;
            }
            default:
                return res.status(404).json({ error: 'Unknown action' });
        }
        await auditSeason(req, `season.poll_${action}`, t.id, details);
        res.json({ success: true, poll });
    } catch (error) {
        return seasonErrorResponse(res, error, 'POST rooms/:roomId/tournaments/:tournamentId/season/polls/:pollId/:action');
    }
});

// Season actions: pause | resume.
router.post('/:roomId/tournaments/:tournamentId/season/:action', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const action = req.params.action as string;
        if (action !== 'pause' && action !== 'resume') return res.status(404).json({ error: 'Unknown action' });
        const t = await SeasonPollService.getSeasonTournament(req.params.tournamentId as string, req.params.roomId as string);
        if (!t) return res.status(404).json({ error: 'Season not found' });
        // Pause is a Season control (ADR 0026) — a poll-only rotation has none.
        if (!SeasonPollService.isSeason(t)) {
            return res.status(409).json({ error: 'Only a Season can be paused.', code: 'NOT_A_SEASON' });
        }
        await SeasonPollService.setPaused(t, action === 'pause');
        await auditSeason(req, `season.${action}`, t.id, {});
        const fresh = (await SeasonPollService.getSeasonTournament(t.id))!;
        res.json({ success: true, paused: !!fresh.season_paused_at, paused_at: fresh.season_paused_at });
    } catch (error) {
        return seasonErrorResponse(res, error, 'POST rooms/:roomId/tournaments/:tournamentId/season/:action');
    }
});

// Player vote (plan §5.4). Room membership is NOT required — the Discord
// poll has no such gate either. roomVisibilityGate applies via router.use.
router.post('/:roomId/season-polls/:pollId/vote', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const parsed = validate(SeasonPollPositionSchema, req.body ?? {});
        if ('error' in parsed) return res.status(400).json({ error: parsed.error });
        const result = await SeasonPollService.vote(
            req.params.roomId as string, req.params.pollId as string, req.user!.discordId!, parsed.data.position,
        );
        res.json({ success: true, ...result });
    } catch (error) {
        return seasonErrorResponse(res, error, 'POST rooms/:roomId/season-polls/:pollId/vote');
    }
});

router.delete('/:roomId/season-polls/:pollId/vote', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        await SeasonPollService.withdrawVote(req.params.roomId as string, req.params.pollId as string, req.user!.discordId!);
        res.json({ success: true, my_vote: null });
    } catch (error) {
        return seasonErrorResponse(res, error, 'DELETE rooms/:roomId/season-polls/:pollId/vote');
    }
});

// ============================================================================
// Live Events (v2.135.0, ADR 0017)
//
// `/events/:id` is the PUBLIC surface - the page a player lands on from a
// scoreboard card or a shared link. The admin surfaces (participants, start
// now / end now) sit behind requireAuth + requireRoomAccess.
//
// Every one of these 404s when the tournament is not an event in THIS room, so
// the routes cannot be used to probe tournament ids across rooms.
// ============================================================================

/** Resolve an event that genuinely belongs to this room, else null. */
/** B36 — `ref` is the event's id or its readable slug (`EventSlugService`). */
async function resolveRoomEvent(roomId: string, ref: string) {
    const byId = await EventService.getEvent(ref);
    if (byId) return byId.game_room_id === roomId ? byId : null;
    const id = await EventSlugService.resolve(roomId, ref);
    return id ? EventService.getEvent(id) : null;
}

router.get('/:roomId/events/:id', roomVisibilityGate, optionalDiscordUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });

        const now = new Date();
        const rounds = await EventService.getRounds(event.id);
        const state = EventService.deriveState(event, rounds, now);

        const { EventResultService } = await import('../../services/EventResultService.js');
        const boards = await EventResultService.getBoards(event.id);
        const standings = await EventResultService.computeStandings(event.id);
        // B36 — each round is drawn as its score card, so it carries the card's look.
        const { EventRoundArtService } = await import('../../services/EventRoundArtService.js');
        const art = await EventRoundArtService.forEvent(event.id);

        const viewerId = req.user?.discordId ?? null;
        const participant = viewerId ? await EventService.isParticipant(event.id, viewerId) : null;
        const firstRoundStart = rounds[0]?.scheduled_start_at ?? null;

        // Check-in opens at `checkin_opens_at` (or immediately when unset) and
        // closes when round 1 starts - there is deliberately no separate close
        // column; an admin adding a straggler is the documented late path.
        const checkinOpen = state === 'checkin'
            || (state === 'upcoming' && !event.checkin_opens_at);

        // v2.159.0 — the check-in LOBBY: who is in, and whether each has a
        // witnessed cabinet ready. Public by owner ruling (names are already
        // public in the standings). Empty once round 1 starts.
        const { EventLobbyService } = await import('../../services/EventLobbyService.js');
        const lobby = await EventLobbyService.roster(event, rounds, now);

        res.json({
            event: {
                id: event.id,
                slug: (await EventSlugService.forRoom(roomId)).get(event.id) ?? event.id,
                tag: event.type || null,
                name: event.name,
                state,
                aggregateMethod: event.aggregate_method,
                minElapsedSec: event.min_elapsed_sec,
                endGraceSec: event.end_grace_sec,
                startDate: event.start_date,
                endDate: event.end_date,
                finishedAt: event.event_finished_at,
            },
            now: now.toISOString(),
            checkin: {
                opensAt: event.checkin_opens_at,
                closesAt: firstRoundStart,
                required: event.checkin_required === 1,
                count: await EventService.participantCount(event.id),
                viewerCheckedIn: !!participant,
            },
            rounds: (boards ?? []).map(b => ({ ...b, art: art.get(b.gameId) ?? null })),
            standings: standings ?? null,
            lobby,
            // v2.232.0 (A33) — an AtGames-linked event offers "Join on AtGames".
            // The code (for joining on a cabinet by hand) goes to signed-in
            // viewers only; the join route reads it from the row, not the client.
            // v2.237.0 (A40) — `joinedVia` says whether (and how) Arcaid knows
            // this viewer is already in it, so the panel shows Joined instead.
            atgames: await (async () => {
                const code = (event as { atgames_invite_code?: string | null }).atgames_invite_code?.trim() || null;
                if (!code) return null;
                const joinedVia = viewerId
                    ? (await AtGamesJoinService.joinedVia([event.id], viewerId)).get(event.id) ?? null
                    : null;
                return { joinable: !event.event_finished_at, code: viewerId ? code : null, joinedVia };
            })(),
            viewer: {
                canCheckIn: !!viewerId && checkinOpen && !participant,
                reason: !viewerId ? 'LOGIN_REQUIRED'
                    : participant ? 'ALREADY_CHECKED_IN'
                    : checkinOpen ? null
                    : 'CHECKIN_CLOSED',
            },
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/events/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/events/:id/checkin', writeLimiter, roomVisibilityGate, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        if (event.event_finished_at) return res.status(409).json({ error: 'This event has finished.', code: 'CHECKIN_CLOSED' });

        const rounds = await EventService.getRounds(event.id);
        const firstStart = rounds[0]?.scheduled_start_at;
        const now = Date.now();

        if (event.checkin_opens_at && now < Date.parse(event.checkin_opens_at)) {
            return res.status(409).json({ error: 'Check-in has not opened yet.', code: 'CHECKIN_NOT_OPEN' });
        }
        // The hard close. `EventSubmissionGate` re-checks the stamp at submit
        // time as defense in depth, so a race here cannot buy anyone a place.
        if (firstStart && now >= Date.parse(firstStart)) {
            return res.status(409).json({
                error: 'Check-in closed when round 1 started. Ask an admin to add you.',
                code: 'CHECKIN_CLOSED',
            });
        }

        const participant = await EventService.checkIn(event.id, req.user!.discordId!);
        res.status(201).json({ success: true, participant });
    } catch (error) {
        const { NotOnRosterError } = await import('../../services/EventService.js');
        if (error instanceof NotOnRosterError) {
            return res.status(403).json({ error: error.message, code: error.code });
        }
        logError('API Error (POST rooms/:roomId/events/:id/checkin):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// The room's live round cards a viewer can join on AtGames (v2.234.0, A36):
// ACTIVE rounds of unfinished events linked to an AtGames private tournament.
// The scoreboard reads this ONCE per load and puts "Join on AtGames" on those
// cards, where "Start attempts" sits. The code goes to signed-in viewers only,
// same as the event page.
router.get('/:roomId/atgames/joinable', roomVisibilityGate, optionalDiscordUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        const rows = await db.all<Array<{ game_id: string; tournament_id: string; tournament_name: string; code: string }>>(
            `SELECT g.id AS game_id, t.id AS tournament_id, t.name AS tournament_name, t.atgames_invite_code AS code
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
              WHERE t.game_room_id = ? AND t.format = 'event' AND t.is_active = 1
                AND t.event_finished_at IS NULL
                AND t.atgames_invite_code IS NOT NULL AND TRIM(t.atgames_invite_code) != ''
                AND g.round_no IS NOT NULL AND g.status = 'ACTIVE'`,
            roomId,
        );
        const viewerId = req.user?.discordId ?? null;
        // v2.237.0 (A40) — per viewer, server-side: joined on any device, by
        // any route Arcaid can see (its own Join, the player's word, a pulled score).
        const joined = await AtGamesJoinService.joinedVia(rows.map(r => r.tournament_id), viewerId);
        res.json({
            games: rows.map(r => ({
                gameId: r.game_id, tournamentId: r.tournament_id, tournamentName: r.tournament_name,
                code: viewerId ? r.code.trim() : null,
                joinedVia: joined.get(r.tournament_id) ?? null,
            })),
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/atgames/joinable):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Join this event's AtGames private tournament as the viewer (v2.232.0, A33).
//
// Joining has to be done AS the player's own AtGames account, so the player
// types their AtGames email and password. They are used for this one request
// and forgotten: the session is dropped before the response, and nothing but
// the `atgames:<id>` link row is kept (owner 2026-11-08: "Ask for password each
// time. I don't want the liability."). The invitation code comes from the
// event row, never from the client. Joining also links the account, through
// the SAME AtGamesIdentityService.linkAccount the Account Settings link uses.
router.post('/:roomId/events/:id/atgames-join', authLimiter, roomVisibilityGate, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const viewerId = req.user!.discordId!;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        if (event.event_finished_at) return res.status(400).json({ error: 'This event is over' });

        const db = await getDatabase();
        const row = await db.get<{ atgames_invite_code: string | null; atgames_tournament_id: string | null }>(
            'SELECT atgames_invite_code, atgames_tournament_id FROM tournaments WHERE id = ?', event.id,
        );
        const code = row?.atgames_invite_code?.trim();
        if (!code) return res.status(400).json({ error: 'This event has no AtGames tournament to join', code: 'NOT_LINKED' });

        const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!email || !password) return res.status(400).json({ error: 'AtGames email and password are required' });

        const { AtGamesPrivateClient, AtGamesAuthError, AtGamesApiError } = await import('../../services/AtGamesPrivateClient.js');
        const { AtGamesIdentityService, AtGamesLinkError } = await import('../../services/AtGamesIdentityService.js');
        const { randomUUID } = await import('crypto');
        const client = new AtGamesPrivateClient({ email, password, deviceFp: randomUUID() });
        try {
            let session;
            try {
                session = await client.ensureSession(true);
            } catch (err) {
                if (err instanceof AtGamesAuthError) {
                    return res.status(401).json({ error: 'AtGames did not accept that email and password', code: 'ATGAMES_AUTH' });
                }
                throw err;
            }

            // Link first: a player who is already in the AtGames tournament
            // still gets linked, so their scores carry their name.
            let linked = false;
            let linkConflict = false;
            if (session.accountId != null) {
                try {
                    await AtGamesIdentityService.linkAccount(session.accountId, viewerId);
                    linked = true;
                } catch (err) {
                    if (err instanceof AtGamesLinkError && err.code === 'LINK_CONFLICT') linkConflict = true;
                    else throw err;
                }
            }

            // v2.237.0 (A40) — a player who joined in the AtGames app or on
            // atgames.net is already in it. Their own tournament list says so,
            // and AtGames would refuse a second join, which read as a failure.
            // A failed look is not a refusal: fall through to the join.
            let alreadyMember = false;
            try {
                const mine = await client.listPrivateTournaments();
                alreadyMember = AtGamesJoinService.isMember(mine, { atgamesId: row?.atgames_tournament_id, code });
            } catch (err) {
                logWarn(`AtGames join: could not read account ${session.accountId ?? '?'}'s tournaments before joining event ${event.id}: ${(err as Error)?.message ?? err}`);
            }
            // The AtGames side is done either way; a failed bookkeeping write
            // must not turn it into an error.
            const remember = (via: 'arcaid' | 'verified') => AtGamesJoinService.record(event.id, viewerId, via)
                .catch(err => logWarn(`AtGames join: could not record the join for event ${event.id}: ${(err as Error)?.message ?? err}`));
            if (alreadyMember) {
                await remember('verified');
                logInfo(`AtGames join: account ${session.accountId ?? '?'} was already in the AtGames tournament for event ${event.id}`);
                void ActivityLogService.record({
                    roomId, category: 'lifecycle', eventType: 'atgames_joined', userId: viewerId,
                    tournamentId: event.id, tournamentName: event.name, source: 'atgames',
                    summary: 'Was already in the AtGames tournament (checked from Arcaid)',
                    details: { atgamesAccountId: session.accountId, linked, linkConflict, alreadyMember: true },
                });
                return res.json({ success: true, tournamentName: event.name, linked, linkConflict, alreadyMember: true });
            }

            let joined;
            try {
                joined = await client.joinPrivateTournament(code);
            } catch (err) {
                if (err instanceof AtGamesApiError) {
                    logWarn(`AtGames join refused for account ${session.accountId ?? '?'} on event ${event.id}: ${err.message}`);
                    return res.status(502).json({ error: err.message, code: 'ATGAMES_REJECTED', linked, linkConflict });
                }
                throw err;
            }

            await remember('arcaid');
            logInfo(`AtGames join: account ${session.accountId ?? '?'} joined AtGames tournament ${joined.id ?? '?'} for event ${event.id}`);
            void ActivityLogService.record({
                roomId, category: 'lifecycle', eventType: 'atgames_joined', userId: viewerId,
                tournamentId: event.id, tournamentName: event.name, source: 'atgames',
                summary: 'Joined the AtGames tournament from Arcaid',
                details: { atgamesAccountId: session.accountId, linked, linkConflict },
            });
            return res.json({ success: true, tournamentName: joined.name ?? event.name, linked, linkConflict, alreadyMember: false });
        } finally {
            client.forget();
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/events/:id/atgames-join):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// "Already joined in the AtGames app?" (v2.237.0, A40). Arcaid cannot read an
// AtGames tournament's member list, so a player who joined in the AtGames app
// or on atgames.net says so here; no AtGames call, no password. The mark only
// changes what Arcaid shows. DELETE takes back the player's own mark and
// nothing else (a join Arcaid saw stays). Both answer the viewer's `joinedVia`
// afterwards, which may still be set when Arcaid knows another way.
router.post('/:roomId/events/:id/atgames-joined', writeLimiter, roomVisibilityGate, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const viewerId = req.user!.discordId!;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        if (event.event_finished_at) return res.status(400).json({ error: 'This event is over' });
        const code = (event as { atgames_invite_code?: string | null }).atgames_invite_code?.trim();
        if (!code) return res.status(400).json({ error: 'This event has no AtGames tournament', code: 'NOT_LINKED' });

        await AtGamesJoinService.record(event.id, viewerId, 'self');
        void ActivityLogService.record({
            roomId, category: 'lifecycle', eventType: 'atgames_join_declared', userId: viewerId,
            tournamentId: event.id, tournamentName: event.name, source: 'atgames',
            summary: 'Said they already joined the AtGames tournament outside Arcaid',
        });
        const joinedVia = (await AtGamesJoinService.joinedVia([event.id], viewerId)).get(event.id) ?? null;
        res.json({ success: true, joinedVia });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/events/:id/atgames-joined):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/events/:id/atgames-joined', roomVisibilityGate, requireLinkedUser, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const viewerId = req.user!.discordId!;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });

        const removed = await AtGamesJoinService.clearSelf(event.id, viewerId);
        if (removed) {
            void ActivityLogService.record({
                roomId, category: 'lifecycle', eventType: 'atgames_join_undeclared', userId: viewerId,
                tournamentId: event.id, tournamentName: event.name, source: 'atgames',
                summary: 'Took back "already joined" for the AtGames tournament',
            });
        }
        const joinedVia = (await AtGamesJoinService.joinedVia([event.id], viewerId)).get(event.id) ?? null;
        res.json({ success: true, joinedVia });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/events/:id/atgames-joined):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/events/:id/checkin', roomVisibilityGate, requireLinkedUser, async (req, res) => {
    try {
        const event = await resolveRoomEvent(req.params.roomId as string, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });

        const rounds = await EventService.getRounds(event.id);
        const firstStart = rounds[0]?.scheduled_start_at;
        // Withdrawing after the event is under way would silently delete the
        // player from standings they already have scores in.
        if (firstStart && Date.now() >= Date.parse(firstStart)) {
            return res.status(409).json({ error: 'The event has already started.', code: 'EVENT_STARTED' });
        }

        const removed = await EventService.withdraw(event.id, req.user!.discordId!);
        res.json({ success: true, removed });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/events/:id/checkin):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/events/:id/participants', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const event = await resolveRoomEvent(req.params.roomId as string, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        const participants = await EventService.listParticipants(event.id);

        // Resolve names at READ time, the same doctrine every leaderboard uses.
        // A check-in roster of raw Discord snowflakes is unusable to the host
        // running the night — they know "Wyo", not 184627390012.
        const { handleOfKey, resolveProfiles, resolveUserLabels } = await import('../../services/PlayerProfileResolver.js');
        const profiles = await resolveProfiles(
            participants.map(p => ({ submitted_by_user_id: p.user_id, discord_user_id: p.user_id })),
        );
        // v2.162.2 — a participant is a bare user id: display_name → username
        // → earliest alias, so a player who never chose a display name still
        // reads as a name rather than a snowflake.
        const labels = await resolveUserLabels(participants.map(p => p.user_id));
        // v2.159.0 — the host sees the same green light the public lobby does.
        const { EventLobbyService } = await import('../../services/EventLobbyService.js');
        const rounds = await EventService.getRounds(event.id);
        const lobby = await EventLobbyService.roster(event, rounds, new Date());
        const lobbyByUser = new Map(lobby.map(e => [e.userId, e]));
        res.json(participants.map((p, i) => ({
            ...p,
            display_name: labels[p.user_id] ?? handleOfKey(p.user_id),
            avatar_hash: profiles[i]?.avatar_hash ?? null,
            avatar_url: profiles[i]?.avatar_url ?? null,
            witness: lobbyByUser.get(p.user_id) ? {
                status: lobbyByUser.get(p.user_id)!.status,
                witnessCheckinAt: lobbyByUser.get(p.user_id)!.witnessCheckinAt,
                openTable: lobbyByUser.get(p.user_id)!.openTable,
                lastSeenAt: lobbyByUser.get(p.user_id)!.lastSeenAt,
                deviceType: lobbyByUser.get(p.user_id)!.deviceType,
                devices: lobbyByUser.get(p.user_id)!.devices,
            } : null,
        })));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/events/:id/participants):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/events/:id/participants', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const event = await resolveRoomEvent(roomId, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        // v2.141.0 — accept @username, not just a raw user id (owner: nobody
        // has player ids handy at the desk). The rules live in ONE place since
        // v2.179.0 (W39), shared with the tournament roster's add:
        // `TournamentEntryService.resolvePlayerRef` — never a guess on two matches.
        const ref = await TournamentEntryService.resolvePlayerRef(
            roomId, typeof req.body?.userId === 'string' ? req.body.userId : '',
        );
        if (!ref.ok) return res.status(ref.httpStatus).json({ error: ref.error });
        const userId = ref.userId;

        // source='admin' deliberately bypasses the late-check-in guard - this
        // IS the straggler mechanism that lets "check-in closes at round 1"
        // stay strict without being cruel. On an invite-only event it also
        // puts the player on the roster (`EventService.checkIn`, W39).
        const actor = req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin';
        const participant = await EventService.checkIn(event.id, userId, 'admin', actor);
        res.status(201).json({ success: true, participant });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/events/:id/participants):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/events/:id/participants/:userId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const event = await resolveRoomEvent(req.params.roomId as string, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        const removed = await EventService.withdraw(event.id, req.params.userId as string);
        res.json({ success: true, removed });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/events/:id/participants/:userId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Admin "start now" / "end now".
 *
 * Both REWRITE THE SCHEDULE and then drive one scheduler tick, rather than
 * flipping `games.status` directly. That keeps a single engine path: the tick
 * owns iScored board creation, cache invalidation, announcements and the
 * event-finished transition, so none of it has to be duplicated here. It also
 * keeps the round window honest - the elapsed figure every score is judged by
 * is measured from the times stored on the row.
 */
router.post('/:roomId/events/:id/rounds/:roundNo/:action', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const action = req.params.action as string;
        if (action !== 'start-now' && action !== 'end-now') {
            return res.status(404).json({ error: 'Unknown action' });
        }
        const event = await resolveRoomEvent(req.params.roomId as string, req.params.id as string);
        if (!event) return res.status(404).json({ error: 'Event not found' });

        const roundNo = Number(req.params.roundNo);
        const rounds = await EventService.getRounds(event.id);
        // A21: a round may hold several tables; the window moves for all of them.
        const tables = rounds.filter(r => r.round_no === roundNo);
        const round = tables[0];
        if (!round) return res.status(404).json({ error: 'Round not found' });

        const db = await getDatabase();
        const now = new Date();

        if (action === 'start-now') {
            if (tables.some(t => t.status !== 'SCHEDULED')) {
                return res.status(409).json({ error: `Round ${roundNo} has already started.`, code: 'ROUND_NOT_SCHEDULED' });
            }
            // Pull the start back to now, keeping the round LENGTH intact so a
            // "25-minute round" is still 25 minutes when started early.
            const lengthMs = Date.parse(round.scheduled_end_at) - Date.parse(round.scheduled_start_at);
            for (const table of tables) {
                await db.run(
                    'UPDATE games SET scheduled_start_at = ?, scheduled_end_at = ? WHERE id = ? AND status = ?',
                    now.toISOString(), new Date(now.getTime() + lengthMs).toISOString(), table.id, 'SCHEDULED',
                );
            }
        } else {
            if (!tables.some(t => t.status === 'ACTIVE')) {
                return res.status(409).json({ error: `Round ${roundNo} is not running.`, code: 'ROUND_NOT_ACTIVE' });
            }
            // End in the past by the full grace, so THIS tick closes it instead
            // of leaving it open for another grace period.
            const graceMs = (event.end_grace_sec ?? 60) * 1000;
            for (const table of tables) {
                await db.run(
                    'UPDATE games SET scheduled_end_at = ? WHERE id = ? AND status = ?',
                    new Date(now.getTime() - graceMs - 1000).toISOString(), table.id, 'ACTIVE',
                );
            }
        }

        const { EventScheduler } = await import('../../engine/EventScheduler.js');
        await EventScheduler.getInstance().tick(now);

        res.json({ success: true, rounds: await EventService.getRounds(event.id) });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/events/:id/rounds/:roundNo/:action):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// S7 — focused pause/resume toggle. Flips tournaments.is_active and reloads the
// Scheduler (which registers/removes the maintenance cron). Preferred over PUT
// so the FE pause button doesn't round-trip the whole config (no clobber of a
// concurrent edit). NOT auto-audited — the app-level auditLog middleware is
// mounted before this router's requireAuth sets req.user (see ROADMAP.md
// "Audit"; a prior version of this comment claimed otherwise). Left
// unaudited deliberately — pause/resume is frequent and reversible, unlike
// the sibling DELETE below.
router.patch('/:roomId/tournaments/:id/active', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.id as string;
        const validationResult = validate(ToggleTournamentActiveSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const db = await getDatabase();
        const tournament = await db.get('SELECT game_room_id FROM tournaments WHERE id = ?', tournamentId);
        if (!tournament || tournament.game_room_id !== roomId) {
            return res.status(404).json({ error: 'Tournament not found' });
        }

        const { is_active } = validationResult.data;
        await TournamentService.setActive(tournamentId, is_active);
        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();

        res.json({ success: true, is_active });
    } catch (error) {
        logError('API Error (PATCH rooms/:roomId/tournaments/:id/active):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/tournaments/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        // S0 (Phase 0): guard against orphaning live games. A bare DELETE here
        // leaves any ACTIVE/QUEUED games with a dangling tournament_id — they
        // drop out of every game_room_id-scoped admin query AND stop importing
        // scores (the poller INNER JOINs tournaments). Block with a 409 listing
        // the blockers; S7 adds an auto-deactivate option in the confirm modal.
        const db = await getDatabase();
        const blockers = await db.all(
            // v2.135.0: SCHEDULED joins the blocker list — a pre-created event
            // round is exactly the kind of live row this guard exists to protect.
            `SELECT id, name, status FROM games
             WHERE tournament_id = ? AND status IN ('ACTIVE', 'QUEUED', 'SCHEDULED')`,
            req.params.id as string
        );
        if (blockers.length > 0) {
            return res.status(409).json({
                error: 'Tournament has active or queued games. Deactivate or remove them before deleting the tournament.',
                games: blockers.map((g: any) => ({ id: g.id, name: g.name, status: g.status })),
            });
        }
        const roomId = req.params.roomId as string;
        const tournamentId = req.params.id as string;
        const tournament = await db.get('SELECT name FROM tournaments WHERE id = ?', tournamentId);
        await TournamentService.delete(tournamentId);
        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();

        // Explicit audit write — auditMiddleware does NOT fire on router
        // routes. Destructive op, unlike the reversible pause/resume PATCH above.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'tournament.delete',
            target_type: 'tournament',
            target_id: tournamentId,
            details: JSON.stringify({ roomId, name: tournament?.name ?? null }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/tournaments/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// C23.4.8: "Which game is this?" - this room's games whose name several
// catalogue games share, and the room's own answer. The path is the room.
router.get('/:roomId/admin/games-to-identify', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CatalogueHealthService } = await import('../../services/CatalogueHealthService.js');
        res.json(await CatalogueHealthService.roomGamesToIdentify(req.params.roomId as string));
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/games-to-identify):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/game-link', requireAuth, requireRoomAccess('roomId'), (req, res) =>
    handleRoomGameLink(req, res, req.params.roomId as string));

// Tournament game activation
router.post('/:roomId/tournaments/:id/activate-game', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const tournamentId = req.params.id as string;
        const { gameName } = req.body;
        if (!gameName || typeof gameName !== 'string') {
            return res.status(400).json({ error: 'gameName is required' });
        }
        // C20.2.1: which game of that name the page offered, when several share it.
        const globalGameId = typeof req.body.globalGameId === 'string' ? req.body.globalGameId : null;
        // C23.4.7: one of that game's VPS tables; none = any version.
        const vpsTableId = typeof req.body.vpsTableId === 'string' && req.body.vpsTableId ? req.body.vpsTableId : null;

        const db = await getDatabase();
        const tournament = await db.get('SELECT id, name, type, mode, discord_channel_id, game_room_id, platform_rules FROM tournaments WHERE id = ?', tournamentId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });

        // Enforce platform rules. Game's effective platforms = catalogue ∪ room tags.
        const platformRules = parseTournamentRules(tournament);
        const { resolveCatalogueEntry, sharedNameRefusal } = await import('../../services/CatalogueEntryResolver.js');
        if (!globalGameId) {
            const shared = await sharedNameRefusal({ name: gameName, tournamentId, roomId: tournament.game_room_id });
            if (shared) return res.status(400).json({ error: shared.message, code: shared.code, choices: shared.choices });
        }
        if (vpsTableId) {
            const { resolveChosenCatalogueRow } = await import('../../services/PickQueueService.js');
            const table = await resolveChosenCatalogueRow({ globalGameId, vpsTableId });
            if (!globalGameId || (table && !table.ok)) {
                return res.status(400).json({ error: table && !table.ok ? table.message : 'Say which game the table is for', code: 'TABLE_MISMATCH' });
            }
        }
        const entry = (await resolveCatalogueEntry({ gameName, tournamentId, globalGameId }))?.entry;
        if (hasAnyPlatformRules(platformRules)) {
            const cataloguePlatforms = entry?.platforms ?? [];
            const roomTags = await RoomGameTagsService.getTagsForGameName(tournament.game_room_id, gameName);
            const gamePlatforms = Array.from(new Set([...cataloguePlatforms, ...roomTags]));
            const gameFeatures = entry?.features ?? [];
            if (!passesplatformRules(gamePlatforms, platformRules, gameFeatures)) {
                return res.status(400).json({ error: `Game "${gameName}" does not meet this tournament's platform requirements` });
            }
        }

        const { TournamentEngine } = await import('../../engine/TournamentEngine.js');
        const engine = TournamentEngine.getInstance();

        const styleId: string | undefined = undefined;

        // v2.6.x: use per-room creds (with env fallback inside the helper) so
        // activate/deactivate paths agree on which iScored account they're
        // hitting. Pre-fix this used `new IScoredClient()` which ignored
        // per-room config and went straight to env, allowing activations to
        // succeed against env creds while later deactivations failed against
        // misconfigured per-room creds — leaving orphaned games on iScored.
        const { GameRoomSettingsService } = await import('../../services/GameRoomSettingsService.js');
        const iscoredSetting = await GameRoomSettingsService.get(req.params.roomId as string, 'ISCORED_ENABLED');
        const iscoredEnabled = iscoredSetting !== 'false';
        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = iscoredEnabled ? await getIScoredCredsForRoom(req.params.roomId as string) : null;

        // F10: activate in Arcaid FIRST and answer; the iScored board is built
        // after the response (createIScoredBoardAfterActivation). Building it
        // inside the request outran Cloudflare's 100 s limit, and an iScored
        // failure refused the activation (ProBros, 2026-11-10).
        await db.exec('BEGIN TRANSACTION');
        try {
            let game;
            try {
                // A47: a table already waiting in the queue goes live from its
                // queued row rather than as a second copy beside it.
                game = await engine.activateGame(tournamentId, gameName, styleId, undefined, false, {
                    actor: adminActor(req),
                    source: 'admin_manual',
                }, { promoteQueued: true, ...(globalGameId && entry?.id === globalGameId ? { chosen: { globalGameId, vpsTableId } } : {}) });
            } catch (err) {
                // v2.103.0 — duplicate-activation guard: surface the friendly
                // message instead of a 500 (the admin can Deactivate the twin
                // first if a re-activation is genuinely intended).
                const { DuplicateActiveGameError } = await import('../../engine/TournamentEngine.js');
                if (err instanceof DuplicateActiveGameError) {
                    await db.exec('ROLLBACK');
                    return res.status(409).json({ error: err.message, code: 'ALREADY_ACTIVE' });
                }
                throw err;
            }
            await db.exec('COMMIT');
            logInfo(`Admin activated game: ${gameName} for tournament ${tournamentId}`);
            res.json({ success: true, gameId: game.id, iscoredStatus: creds ? 'pending' : 'skipped' });

            // Announce activation in Discord — through the shared helper, so
            // the admin page, web picks and both slash commands post the same
            // embed (v2.155.7). The helper resolves the channel through
            // resolveAnnouncementChannelId, which also honours DISCORD_ENABLED
            // and the per-tournament 'none' sentinel that the hand-rolled
            // lookup this replaced had bypassed.
            trackBackground(engine.announceGameActivated({ tournamentId, gameName, gameId: game.id }).catch(err =>
                logWarn('Failed to send activation announcement:', err)
            ));

            // Builds, links, then reorders the lineup; never throws. A promoted
            // queued row (A47) may already carry a board.
            if (creds && !game.iscoredId) {
                void createIScoredBoardAfterActivation({
                    roomId: req.params.roomId as string,
                    tournamentId,
                    tournamentType: tournament.type,
                    gameId: game.id,
                    gameName,
                    styleId,
                    creds,
                });
            }
        } catch (dbError) {
            await db.exec('ROLLBACK');
            throw dbError;
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Internal Server Error';
        logError('API Error (POST rooms/:roomId/tournaments/:id/activate-game):', error);
        res.status(500).json({ error: message });
    }
});

// Pin a game from the room's library to the scoreboard as a standalone
// (non-tournament) entry. Body: { gameName, createOnIScored?, iScoredTags? }.
// v2.4.0 feature — see src/engine/gameCreation.ts for the data-model invariants.
router.post('/:roomId/games/pin', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { gameName, createOnIScored, iScoredTags, globalGameId } = req.body ?? {};
        if (!gameName || typeof gameName !== 'string') {
            return res.status(400).json({ error: 'gameName is required' });
        }
        if (createOnIScored !== undefined && typeof createOnIScored !== 'boolean') {
            return res.status(400).json({ error: 'createOnIScored must be a boolean' });
        }
        if (iScoredTags !== undefined && (!Array.isArray(iScoredTags) || iScoredTags.some((t: unknown) => typeof t !== 'string'))) {
            return res.status(400).json({ error: 'iScoredTags must be an array of strings' });
        }

        // Validate the game exists in the catalogue to prevent typo pins.
        const db = await getDatabase();
        const exists = await db.get(
            `SELECT 1 FROM global_games WHERE name = ? COLLATE NOCASE AND status = 'approved' LIMIT 1`,
            gameName,
        );
        if (!exists) {
            return res.status(404).json({ error: `Game "${gameName}" not found in the catalogue — pin the canonical name` });
        }

        // C23.4.7: a shared name needs the exact game, or its scores never reach Global.
        if (typeof globalGameId !== 'string' || !globalGameId) {
            const { sharedNameRefusal } = await import('../../services/CatalogueEntryResolver.js');
            const shared = await sharedNameRefusal({ name: gameName, roomId });
            if (shared) return res.status(400).json({ error: shared.message, code: shared.code, choices: shared.choices });
        }

        try {
            const { pinGameToScoreboard } = await import('../../engine/gameCreation.js');
            const result = await pinGameToScoreboard({
                roomId, gameName, createOnIScored: !!createOnIScored,
                iScoredTags: iScoredTags ?? ['MG'],
                globalGameId: typeof globalGameId === 'string' ? globalGameId : null,
            });
            res.json(result);
        } catch (err) {
            // Unique-partial-index violation (074) = double pin attempt.
            const msg = err instanceof Error ? err.message : String(err);
            if (/UNIQUE constraint failed/i.test(msg)) {
                return res.status(409).json({ error: `"${gameName}" is already pinned in this room` });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/games/pin):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Unpin a standalone game. Query: ?deleteOnIScored=true to also remove the
// iScored row. Score history is always preserved (submissions.game_id → NULL
// before DELETE).
router.delete('/:roomId/games/pinned/:gameId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const deleteOnIScored = req.query.deleteOnIScored === 'true';

        const { unpinGameFromScoreboard } = await import('../../engine/gameCreation.js');
        const result = await unpinGameFromScoreboard({ roomId, gameId, deleteOnIScored });
        if (!result.deleted) {
            return res.status(404).json({ error: 'Pinned game not found in this room' });
        }
        res.json(result);
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/games/pinned/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * Validate this room's iScored credentials with a quick login attempt.
 * Returns `{ ok: true }` on success or `{ ok: false, error }` on auth failure.
 * 200 status either way — auth failure is a valid response, not a server error.
 *
 * Login is the slow path (Playwright, ~10–20s with retry). Caller should
 * disable the button while in flight.
 */
router.post('/:roomId/iscored/validate', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(roomId);
        if (!creds) {
            return res.json({
                ok: false,
                error: 'No iScored credentials configured for this room (and no environment fallback set).',
            });
        }
        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
        try {
            // Driving an empty fn through the registry exercises the same
            // connect path as real work; if creds are bad, withSession throws.
            await IScoredSessionRegistry.getInstance().withSession(creds, async () => {});
            res.json({ ok: true, username: creds.username });
        } catch (err) {
            res.json({
                ok: false,
                username: creds.username,
                error: err instanceof Error ? err.message : 'Login failed',
            });
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/iscored/validate):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Game deactivation
router.post('/:roomId/games/:id/deactivate', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.id as string;
        const { TournamentEngine } = await import('../../engine/TournamentEngine.js');
        const engine = TournamentEngine.getInstance();
        const dbOnly = req.body?.dbOnly === true;
        const result = await engine.deactivateGame(gameId, dbOnly);

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'game.deactivate',
            target_type: 'game',
            target_id: gameId,
            details: JSON.stringify({ roomId, ...result }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true, ...result });
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Internal Server Error';
        logError('API Error (POST rooms/:roomId/games/:id/deactivate):', error);
        res.status(400).json({ error: message });
    }
});

// COMPLETED games that still appear on the public scoreboard because their
// tournament's cleanup_rule retains them (mode='scheduled' or mode='retain'
// with count>0). Surfaces them so admins can Delete one before the scheduled
// cleanup fires — otherwise a deactivated game with no scores can sit on the
// scoreboard indefinitely with no admin affordance to remove it. Mirrors the
// retention logic in LeaderboardService.getActiveLeaderboards.
router.get('/:roomId/games/retained-completed', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();

        const tournaments = await db.all(
            `SELECT id, name, type, cleanup_rule, COALESCE(display_order, 9999) AS display_order
             FROM tournaments WHERE is_active = 1 AND game_room_id = ?`,
            roomId,
        );

        const rows: any[] = [];
        for (const t of tournaments as Array<{ id: string; name: string; type: string; cleanup_rule: string }>) {
            let rule: { mode?: string; count?: number } = { mode: 'retain', count: 0 };
            try { rule = JSON.parse(t.cleanup_rule || '{}'); } catch {}

            if (rule.mode === 'immediate' || rule.mode === 'never' || (rule.mode === 'retain' && (rule.count || 0) === 0)) continue;

            // Hard cap on scheduled mode so a long-running tournament with
            // years of history doesn't dump everything into the admin table.
            const limit = rule.mode === 'retain' ? (rule.count || 0) : 100;
            const games = await db.all(
                `SELECT g.id, g.name, g.display_name, g.status, g.iscored_id, g.end_date,
                        ? AS tournament_id, ? AS tournament_name, ? AS tournament_type
                 FROM games g
                 WHERE g.tournament_id = ? AND g.status = 'COMPLETED'
                 ORDER BY g.end_date DESC
                 LIMIT ?`,
                t.id, t.name, t.type, t.id, limit,
            );
            rows.push(...games);
        }

        // Most recently ended first across tournaments.
        rows.sort((a, b) => (b.end_date || '').localeCompare(a.end_date || ''));
        res.json(rows);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/retained-completed):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Destructive removal — pairs with deactivate. Use when a game was activated
// in the wrong tournament (or otherwise should never have existed).
// Final-syncs scores, deletes from iScored, orphans local scores (preserves
// player history per ADR 0005), and DELETEs the games row. Scoped to the room
// so admins can only remove games inside rooms they manage.
router.delete('/:roomId/games/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.id as string;
        const db = await getDatabase();

        // Verify the game lives in this room (via tournament join, or via
        // games.game_room_id for pinned rows that have no tournament_id).
        const game = await db.get(`
            SELECT g.id, g.status, g.tournament_id,
                   COALESCE(t.game_room_id, g.game_room_id) AS resolved_room_id
            FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id
            WHERE g.id = ?
        `, gameId);
        if (!game) return res.status(404).json({ error: 'Game not found' });
        if (game.resolved_room_id !== roomId) {
            return res.status(404).json({ error: 'Game not found in this room' });
        }

        // S7 — active/queued siblings list. Returned in both the 409 block
        // payload (so the FE can offer "deactivate and remove") and the success
        // response. Scoped to the SAME tournament so the modal shows siblings;
        // for a pinned row (tournament_id NULL) this resolves to just itself if
        // ACTIVE.
        const siblings = game.tournament_id
            ? await db.all(
                `SELECT id, name, status FROM games
                 WHERE tournament_id = ? AND status IN ('ACTIVE','QUEUED')`,
                game.tournament_id
            )
            : await db.all(
                `SELECT id, name, status FROM games
                 WHERE id = ? AND status IN ('ACTIVE','QUEUED')`,
                gameId
            );
        const games = siblings.map((g: any) => ({ id: g.id, name: g.name, status: g.status }));

        const deactivateActive = req.body?.deactivateActive === true || req.query.deactivateActive === 'true';

        const { TournamentEngine } = await import('../../engine/TournamentEngine.js');
        const engine = TournamentEngine.getInstance();

        // Default behavior on an ACTIVE game: block with 409 and the blocker
        // list. The FE confirm modal re-submits with deactivateActive:true.
        if (game.status === 'ACTIVE' && !deactivateActive) {
            return res.status(409).json({
                error: 'Game is active. Deactivate it first, or pass deactivateActive to deactivate-and-remove.',
                games,
            });
        }

        // Deactivate-and-remove branch: end-of-round semantics (finalSync +
        // iScored lock + mark COMPLETED). Does NOT delete the row, so there's
        // nothing to orphan — iscored_id stays non-NULL for cleanup policies.
        if (game.status === 'ACTIVE' && deactivateActive) {
            const deactivateResult = await engine.deactivateGame(gameId);
            // The one activity row for this (it mirrors into the activity log, B50).
            await RotationAuditService.log({
                gameRoomId: roomId,
                tournamentId: game.tournament_id ?? null,
                tournamentName: deactivateResult.tournamentName,
                eventType: 'game_deactivated',
                actor: adminActor(req),
                gameId,
                gameName: deactivateResult.gameName,
                details: {
                    trigger: 'admin',
                    iscoredStatus: deactivateResult.iscoredStatus,
                    finalSyncedScores: deactivateResult.finalSyncedScores ?? 0,
                },
            });

            // Explicit audit write — auditMiddleware does NOT fire on router routes.
            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
                action: 'game.deactivate',
                target_type: 'game',
                target_id: gameId,
                details: JSON.stringify({ roomId, ...deactivateResult }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            return res.json({ success: true, action: 'deactivated', ...deactivateResult, games });
        }

        // Otherwise (COMPLETED / QUEUED / pinned-inactive): destructive removal
        // with ADR 0005 orphan-then-delete (handled inside deleteGameCompletely).
        const result = await engine.deleteGameCompletely(gameId);
        // The one activity row for this, as above.
        await RotationAuditService.log({
            gameRoomId: roomId,
            tournamentId: game.tournament_id ?? null,
            tournamentName: result.tournamentName,
            eventType: 'game_deleted',
            actor: adminActor(req),
            gameId,
            gameName: result.gameName,
            details: {
                route: 'tournament_game_delete',
                previousStatus: game.status,
                iscoredStatus: result.iscoredStatus,
                scoresOrphaned: result.scoresOrphaned,
            },
        });

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'game.delete',
            target_type: 'game',
            target_id: gameId,
            details: JSON.stringify({ roomId, ...result }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true, action: 'deleted', ...result });
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Internal Server Error';
        logError('API Error (DELETE rooms/:roomId/games/:id):', error);
        res.status(400).json({ error: message });
    }
});

// Active games list
router.get('/:roomId/games/active', async (req, res) => {
    try {
        const db = await getDatabase();
        const rows = await db.all(
            `SELECT g.id, g.name, g.display_name, g.tournament_id, g.iscored_id, g.start_date,
                    g.catalogue_style_id, g.style_header_disabled,
                    g.bg_zoom, g.bg_pos_x, g.bg_pos_y,
                    t.name as tournament_name, t.type as tournament_type
             FROM games g JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.status = 'ACTIVE' AND t.game_room_id = ?
             ORDER BY g.start_date DESC`,
            req.params.roomId as string
        );
        res.json(rows);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/active):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ── Manual card order (v2.118.0) ──────────────────────────────────────────
// The admin Leaderboard page's drag-to-reposition. One per-room override of
// the configured (tournament) order, self-invalidating from a stored
// fingerprint — no rotation hooks anywhere; see CardOrderService. Every write
// emits a ROOM-SCOPED `leaderboard:updated` so the public Scoreboard, the
// kiosk on the wall and any other open admin page repaint themselves.
router.get('/:roomId/admin/leaderboard/card-order', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CardOrderService } = await import('../../services/CardOrderService.js');
        const status = await CardOrderService.getStatus(req.params.roomId as string);
        res.json(status);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/leaderboard/card-order):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/:roomId/admin/leaderboard/card-order', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(CardOrderSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const roomId = req.params.roomId as string;
        const { CardOrderService } = await import('../../services/CardOrderService.js');
        const result = await CardOrderService.save(roomId, validationResult.data.gameIds);
        if (!result.ok) {
            return res.status(400).json({
                error: `Not cards on this room's leaderboard: ${result.invalid.join(', ')}`,
                invalid: result.invalid,
            });
        }

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'leaderboard.card_order_set',
            target_type: 'game_room',
            target_id: roomId,
            details: JSON.stringify({ count: validationResult.data.gameIds.length }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        const { emitLeaderboardUpdated } = await import('../websocket.js');
        emitLeaderboardUpdated(roomId, { gameId: '' });

        res.json({ active: true, savedAt: result.savedAt });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/leaderboard/card-order):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/admin/leaderboard/card-order', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { CardOrderService } = await import('../../services/CardOrderService.js');
        await CardOrderService.clear(roomId);

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'leaderboard.card_order_clear',
            target_type: 'game_room',
            target_id: roomId,
            details: '{}',
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        const { emitLeaderboardUpdated } = await import('../websocket.js');
        emitLeaderboardUpdated(roomId, { gameId: '' });

        res.json({ active: false, savedAt: null });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/leaderboard/card-order):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Update game display name
router.patch('/:roomId/admin/games/:gameId/display-name', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const gameId = req.params.gameId as string;
        const roomId = req.params.roomId as string;
        const { displayName } = req.body;
        if (displayName !== null && displayName !== undefined && typeof displayName !== 'string') {
            return res.status(400).json({ error: 'displayName must be a string or null' });
        }
        const db = await getDatabase();
        // Verify game belongs to this room
        const game = await db.get(
            `SELECT g.id, g.name FROM games g JOIN tournaments t ON g.tournament_id = t.id WHERE g.id = ? AND t.game_room_id = ?`,
            gameId, roomId
        );
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        const value = displayName?.trim() || null;
        await db.run('UPDATE games SET display_name = ? WHERE id = ?', value, gameId);

        // Invalidate leaderboard cache
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);

        res.json({ success: true, displayName: value });
    } catch (error) {
        logError('API Error (PATCH rooms/:roomId/admin/games/:gameId/display-name):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Update game notes
router.patch('/:roomId/admin/games/:gameId/notes', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const gameId = req.params.gameId as string;
        const roomId = req.params.roomId as string;
        const { notes } = req.body;
        const db = await getDatabase();

        const game = await db.get(`
            SELECT g.*, t.game_room_id
            FROM games g JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND t.game_room_id = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        const value = typeof notes === 'string' ? notes.trim() || null : null;
        await db.run('UPDATE games SET notes = ? WHERE id = ?', value, gameId);

        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);

        res.json({ success: true, notes: value });
    } catch (error) {
        logError('API Error (PATCH rooms/:roomId/admin/games/:gameId/notes):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Get default catalogue style for a game in room's library
router.get('/:roomId/game_library/:name/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const gameName = req.params.name as string;
        const style = await GameLibraryService.getRoomGameStyle(req.params.roomId as string, gameName);
        res.json({
            catalogueStyleId: style?.catalogue_style_id || null,
            headerDisabled: style?.style_header_disabled === 1,
            bgZoom: style?.bg_zoom ?? null,
            bgPosX: style?.bg_pos_x ?? null,
            bgPosY: style?.bg_pos_y ?? null,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/game_library/:name/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Set default catalogue style for a game in room's library
router.put('/:roomId/game_library/:name/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const gameName = req.params.name as string;
        const validationResult = validate(AssignStyleSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const { catalogueStyleId, headerDisabled, bgZoom, bgPosX, bgPosY } = validationResult.data;
        const updated = await GameLibraryService.setRoomGameStyle(
            req.params.roomId as string, gameName, catalogueStyleId, headerDisabled, { bgZoom, bgPosX, bgPosY }
        );
        if (!updated) return res.status(404).json({ error: 'Game not found in room library' });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/game_library/:name/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Clear default catalogue style for a game in room's library
router.delete('/:roomId/game_library/:name/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const gameName = req.params.name as string;
        await GameLibraryService.setRoomGameStyle(req.params.roomId as string, gameName, null, false);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/game_library/:name/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Ranking groups (write operations)
router.post('/:roomId/ranking-groups', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(CreateRankingGroupSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { RankingService } = await import('../../services/RankingService.js');
        const data = { ...validationResult.data, game_room_id: req.params.roomId as string };
        await RankingService.create(data);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/ranking-groups):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/:roomId/ranking-groups/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(UpdateRankingGroupSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { RankingService } = await import('../../services/RankingService.js');
        await RankingService.update(req.params.id as string, validationResult.data);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/ranking-groups/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.delete('/:roomId/ranking-groups/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        await RankingService.delete(req.params.id as string);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/ranking-groups/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/ranking-groups/:id/recompute', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { RankingService } = await import('../../services/RankingService.js');
        await RankingService.invalidate(req.params.id as string);
        const rankings = await RankingService.computeRankings(req.params.id as string);
        res.json({ success: true, count: rankings.length });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/ranking-groups/:id/recompute):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Ranking-group card background (v2.9x, owner-designed 2026-08-09) ---
// Mirrors the game-style PUT+DELETE pair above. A ranking group has no
// header/logo — just one background-image slot — so this is deliberately
// narrower than AssignImageSchema (no imageType).

// Assign a background style to a ranking group
router.put('/:roomId/ranking-groups/:id/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignRankingGroupStyleSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { styleId } = validationResult.data;

        // Verify the group belongs to this room before touching it.
        const db = await getDatabase();
        const group = await db.get(
            `SELECT id FROM ranking_groups WHERE id = ? AND game_room_id = ?`,
            req.params.id as string, req.params.roomId as string
        );
        if (!group) return res.status(404).json({ error: 'Ranking group not found in this room' });

        const { RankingService } = await import('../../services/RankingService.js');
        const result = await RankingService.setBgStyle(req.params.id as string, styleId);
        if (!result.ok) return res.status(400).json({ error: result.error });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/ranking-groups/:id/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Clear the background style from a ranking group
router.delete('/:roomId/ranking-groups/:id/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const db = await getDatabase();
        const group = await db.get(
            `SELECT id FROM ranking_groups WHERE id = ? AND game_room_id = ?`,
            req.params.id as string, req.params.roomId as string
        );
        if (!group) return res.status(404).json({ error: 'Ranking group not found in this room' });

        const { RankingService } = await import('../../services/RankingService.js');
        await RankingService.setBgStyle(req.params.id as string, null);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/ranking-groups/:id/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Merge / rename player (sync-alias username rewrite).
//
// S7 SECURITY: gate relaxed from requireSuperAdmin → requireRoomAccess. This is
// SAFE *only because* every score-table UPDATE/DELETE below is room-scoped to
// :roomId via explicit WHERE clauses (direct game_room_id column where present;
// game→tournament join for submissions/scores which have no room column). The
// room-scoping is the SOLE guarantee that a room_admin cannot touch another
// room's data — there must be NO bare LOWER(iscored_username) statement here.
//
// The two GLOBAL identity writes (user_mappings UPDATE + player_aliases INSERT)
// affect cross-room attribution + forward-sync for every room, so they run ONLY
// when the caller is super_admin (`includeGlobalIdentity`). A room_admin rename
// runs ONLY the four room-scoped score-table statements.
//
// Audit: NOT automatic — the app-level auditLog middleware is mounted before
// this router's requireAuth sets req.user, so it never fires here (see
// ROADMAP.md "Audit"; a prior version of this comment claimed otherwise).
// Explicit AuditService.log call below on commit; dry-run
// (?dryRun=true | body dryRun) runs the gathering SELECTs only — no writes,
// so it is NOT audited.
router.post('/:roomId/admin/merge-player', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const validationResult = validate(MergePlayerSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const { fromUsername, toUsername } = validationResult.data;
        if (fromUsername.toLowerCase() === toUsername.toLowerCase()) {
            return res.status(400).json({ error: 'Source and target usernames are the same' });
        }

        const isSuperAdmin = req.user?.role === 'super_admin';
        const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;

        const { MergeService } = await import('../../services/MergeService.js');

        // DRY-RUN: same room-scoped gathering SELECTs as the commit, no writes.
        if (dryRun) {
            const rowsAffected = await MergeService.previewRename(roomId, fromUsername, toUsername, isSuperAdmin);
            return res.json({
                dryRun: true,
                rowsAffected: {
                    submissions: rowsAffected.submissions,
                    scores: rowsAffected.scores,
                    community_scores: rowsAffected.community_scores,
                    score_history: rowsAffected.score_history,
                    user_mappings: rowsAffected.user_mappings,
                    player_aliases: rowsAffected.player_aliases,
                },
                total: rowsAffected.total,
                globalIdentityWillUpdate: isSuperAdmin,
            });
        }

        const db = await getDatabase();

        // 1. submissions: rename the `${gameId}-${username}` IDs and keep the
        //    higher score on conflicts. Source set is room-scoped via the
        //    game→tournament join (submissions has no room column); g.game_room_id
        //    is the OR branch for pinned rows (tournament_id NULL).
        const syncRows = await db.all(
            `SELECT s.id, s.game_id, s.score FROM submissions s
             LEFT JOIN games g ON g.id = s.game_id
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE LOWER(s.iscored_username) = LOWER(?)
               AND s.id LIKE '%' || '-' || ?
               AND (s.submitted_from_room_id = ? OR t.game_room_id = ? OR g.game_room_id = ?)`,
            fromUsername, fromUsername.toLowerCase(), roomId, roomId, roomId
        );
        let submissionsRenamed = 0;
        for (const row of syncRows) {
            const newId = `${row.game_id}-${toUsername.toLowerCase()}`;
            const existing = await db.get('SELECT id, score FROM submissions WHERE id = ?', newId);
            if (existing) {
                if (row.score > existing.score) {
                    // Source has higher score — replace target
                    await db.run('DELETE FROM submissions WHERE id = ?', existing.id);
                    await db.run('UPDATE submissions SET id = ?, iscored_username = ? WHERE id = ?', newId, toUsername, row.id);
                } else {
                    // Target has higher or equal score — delete source
                    await db.run('DELETE FROM submissions WHERE id = ?', row.id);
                }
            } else {
                await db.run('UPDATE submissions SET id = ?, iscored_username = ? WHERE id = ?', newId, toUsername, row.id);
            }
            submissionsRenamed++;
        }

        // 2. Catch any remaining room-scoped submissions not matched by ID pattern.
        const subResult = await db.run(
            `UPDATE submissions SET iscored_username = ?
             WHERE id IN (
                SELECT s.id FROM submissions s
                LEFT JOIN games g ON g.id = s.game_id
                LEFT JOIN tournaments t ON t.id = g.tournament_id
                WHERE LOWER(s.iscored_username) = LOWER(?)
                  AND (s.submitted_from_room_id = ? OR t.game_room_id = ? OR g.game_room_id = ?))`,
            toUsername, fromUsername, roomId, roomId, roomId
        );

        // 3. Scores table (no room column, no submitted_from_room_id → join only).
        const scoreResult = await db.run(
            `UPDATE scores SET iscored_username = ?
             WHERE id IN (
                SELECT sc.id FROM scores sc
                LEFT JOIN games g ON g.id = sc.game_id
                LEFT JOIN tournaments t ON t.id = g.tournament_id
                WHERE LOWER(sc.iscored_username) = LOWER(?)
                  AND (t.game_room_id = ? OR g.game_room_id = ?))`,
            toUsername, fromUsername, roomId, roomId
        );

        // 4. Community scores (direct game_room_id column).
        const communityResult = await db.run(
            'UPDATE community_scores SET iscored_username = ? WHERE LOWER(iscored_username) = LOWER(?) AND game_room_id = ?',
            toUsername, fromUsername, roomId
        );

        // 5. Score history (direct game_room_id column).
        const historyResult = await db.run(
            'UPDATE score_history SET iscored_username = ? WHERE LOWER(iscored_username) = LOWER(?) AND game_room_id = ?',
            toUsername, fromUsername, roomId
        );

        let globalIdentityUpdated = false;
        let userMappingsAffected = 0;
        if (isSuperAdmin) {
            // Count the from-rows BEFORE the rewrite so rowsAffected matches the
            // dry-run computation exactly (which counts LOWER(from)).
            userMappingsAffected = (await db.get<{ n: number }>(
                'SELECT COUNT(*) AS n FROM user_mappings WHERE LOWER(iscored_username) = LOWER(?)', fromUsername
            ))?.n ?? 0;

            // 6. User mappings (GLOBAL — cross-room attribution). super_admin only.
            await db.run(
                'UPDATE user_mappings SET iscored_username = ? WHERE LOWER(iscored_username) = LOWER(?)',
                toUsername, fromUsername
            );

            // 7. Fix discord_user_id on merged rows — resolve target's real
            //    Discord ID. Scoped to this room so it can't touch other tenants.
            const targetMapping = await db.get(
                'SELECT discord_user_id FROM user_mappings WHERE LOWER(iscored_username) = LOWER(?)',
                toUsername
            );
            if (targetMapping?.discord_user_id) {
                await db.run(
                    `UPDATE submissions SET discord_user_id = ?
                     WHERE id IN (
                        SELECT s.id FROM submissions s
                        LEFT JOIN games g ON g.id = s.game_id
                        LEFT JOIN tournaments t ON t.id = g.tournament_id
                        WHERE LOWER(s.iscored_username) = LOWER(?)
                          AND (s.submitted_from_room_id = ? OR t.game_room_id = ? OR g.game_room_id = ?))
                       AND (discord_user_id LIKE 'iscored:%' OR discord_user_id IN ('COMMUNITY', 'ANON'))`,
                    targetMapping.discord_user_id, toUsername, roomId, roomId, roomId
                );
                await db.run(
                    `UPDATE community_scores SET discord_user_id = ? WHERE LOWER(iscored_username) = LOWER(?) AND game_room_id = ? AND (discord_user_id LIKE 'iscored:%' OR discord_user_id IN ('COMMUNITY', 'ANON'))`,
                    targetMapping.discord_user_id, toUsername, roomId
                );
            }

            // 8. Record alias (GLOBAL — drives ScoreSyncPoller forward mapping).
            await db.run(
                'INSERT OR REPLACE INTO player_aliases (old_username, new_username) VALUES (?, ?)',
                fromUsername.toLowerCase(), toUsername
            );
            globalIdentityUpdated = true;
        }

        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidateAll();
        const { RankingService } = await import('../../services/RankingService.js');
        await RankingService.invalidateAll();

        const submissionsUpdated = submissionsRenamed + (subResult.changes || 0);
        const scoresUpdated = (scoreResult.changes || 0) + (communityResult.changes || 0) + (historyResult.changes || 0);
        // rowsAffected re-uses the dry-run counter shape, computed with the same
        // room-scoped WHERE clauses (so dry-run === commit, regression test #2).
        // For the from→to rename the source rows now read as `toUsername`, so we
        // report the actual changed counts captured above rather than recounting.
        const rowsAffected = {
            submissions: submissionsUpdated,
            scores: scoreResult.changes || 0,
            community_scores: communityResult.changes || 0,
            score_history: historyResult.changes || 0,
            user_mappings: globalIdentityUpdated ? userMappingsAffected : 0,
            player_aliases: globalIdentityUpdated ? 1 : 0,
        };
        const total = rowsAffected.submissions + rowsAffected.scores + rowsAffected.community_scores
            + rowsAffected.score_history + rowsAffected.user_mappings + rowsAffected.player_aliases;

        logInfo(`Renamed player '${fromUsername}' -> '${toUsername}' in room ${roomId}: ${total} records updated (global identity: ${globalIdentityUpdated})`);

        // Explicit audit write — see header comment above.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'player.merge',
            target_type: 'player',
            target_id: toUsername,
            details: JSON.stringify({ roomId, fromUsername, toUsername, total, globalIdentityUpdated }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({
            success: true,
            submissionsUpdated,
            scoresUpdated,
            rowsAffected,
            total,
            globalIdentityUpdated,
        });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/merge-player):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Scheduler reload
router.post('/:roomId/scheduler/reload', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();
        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/scheduler/reload):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Reorder iScored lineup
router.post('/:roomId/tournaments/reorder-lineup', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { TournamentEngine } = await import('../../engine/TournamentEngine.js');
        const engine = TournamentEngine.getInstance();
        await engine.reorderIScoredLineup();
        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/tournaments/reorder-lineup):', error);
        const message = error instanceof Error ? error.message : 'Internal Server Error';
        res.status(500).json({ error: message });
    }
});

// --- Admin management endpoints ---

// List room admins
router.get('/:roomId/admins', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const localAdmins = await AdminService.getLocalAdmins(roomId);
        const discordAdmins = await AdminService.getRoomDiscordAdmins(roomId);
        res.json({ localAdmins, discordAdmins });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admins):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Create local admin
router.post('/:roomId/admins/local', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(CreateLocalAdminSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const { username, password, display_name } = validationResult.data;
        const roomId = req.params.roomId as string;

        const existing = await AdminService.getLocalAdminByUsername(roomId, username);
        if (existing) return res.status(409).json({ error: 'Username already exists for this room' });

        const admin = await AdminService.createLocalAdmin(roomId, username, password, display_name);

        // Explicit audit write — auditMiddleware does NOT fire on router
        // routes. Identity op (grants room-admin credentials) — never logs
        // the password.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'admin.local_add',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ username, displayName: display_name ?? null }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true, admin });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admins/local):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Delete local admin
router.delete('/:roomId/admins/local/:id', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const admin = await AdminService.getLocalAdminById(req.params.id as string);
        if (!admin || admin.game_room_id !== roomId) {
            return res.status(404).json({ error: 'Local admin not found in this room' });
        }
        await AdminService.deleteLocalAdmin(req.params.id as string);

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'admin.local_remove',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ username: admin.username }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admins/local/:id):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Reset local admin password
router.post('/:roomId/admins/local/:id/reset-password', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { newPassword } = req.body;
        if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }
        const roomId = req.params.roomId as string;
        const admin = await AdminService.getLocalAdminById(req.params.id as string);
        if (!admin || admin.game_room_id !== roomId) {
            return res.status(404).json({ error: 'Local admin not found in this room' });
        }
        await AdminService.resetLocalAdminPassword(req.params.id as string, newPassword);

        // Explicit audit write — auditMiddleware does NOT fire on router
        // routes. Security-sensitive — never logs the password itself.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'admin.local_reset_password',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ username: admin.username }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admins/local/:id/reset-password):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Add Discord admin to room
router.post('/:roomId/admins/discord', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { discord_user_id, discord_user, role } = req.body;
        const input = discord_user || discord_user_id;
        if (!input) return res.status(400).json({ error: 'discord_user or discord_user_id required' });

        const roomId = req.params.roomId as string;

        // Resolve username to ID if needed
        let resolvedId: string;
        if (isProviderUserId(input.trim())) {
            // Accept a pasted Discord snowflake OR a `google:<sub>` id directly —
            // granting room-admin to a Google-identified user by pasted ID is
            // legitimate (role derivation is table-based and provider-agnostic).
            resolvedId = input.trim();
        } else {
            const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
            const hasBotToken = !!process.env.DISCORD_BOT_TOKEN;
            if (!hasBotToken || !guildId) {
                const missing = [
                    !hasBotToken ? 'Discord bot token (Super-Admin → Global Settings)' : null,
                    !guildId ? 'Discord Guild ID (this room\'s Discord section)' : null,
                ].filter(Boolean).join(' and ');
                return res.status(400).json({
                    error: `Username lookup is not configured — set ${missing}. In the meantime, paste the user's numeric Discord ID (Developer Mode → Copy User ID).`,
                });
            }
            const { resolveDiscordUserId } = await import('../../utils/discord.js');
            const resolved = await resolveDiscordUserId(input.trim(), guildId);
            if (!resolved) {
                return res.status(400).json({ error: `Could not find Discord user "${input}" in the configured guild. Make sure the bot is a member of the guild with the Server Members Intent enabled, or paste their numeric user ID instead.` });
            }
            resolvedId = resolved;
        }

        await AdminService.addRoomDiscordAdmin(roomId, resolvedId, role || 'admin');

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'admin.discord_add',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ discordUserId: resolvedId, role: role || 'admin' }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        // Fire-and-forget "you've been added as an admin" DM (feature/admin-
        // users-card Task C) — never blocks or fails the grant itself.
        // `resolvedId` may itself be a Discord snowflake, OR a `google:*` id
        // with no DM channel of its own — either way, walk the identity-link
        // graph the same cheap way `ScoreReportService.sendBanNotification`
        // does (`BanService.expandIdentityCandidates`, single source of
        // truth for this expansion) and DM whichever linked alias is a real
        // Discord id. A `google:*` grant with no linked Discord account finds
        // none and is silently skipped — same "no DM channel exists" rule
        // `BanNotificationService` applies.
        trackBackground((async () => {
            try {
                const { BanService } = await import('../../services/BanService.js');
                const candidates = await BanService.expandIdentityCandidates(resolvedId);
                const dmTarget = candidates.find(isDiscordUserId);
                if (!dmTarget) return;

                const db = await getDatabase();
                const roomRow = await db.get<{ name: string; slug: string }>(
                    'SELECT name, slug FROM game_rooms WHERE id = ?', roomId,
                );
                if (!roomRow) return;

                const { sendDirectMessage } = await import('../../utils/discord.js');
                const message = [
                    `\u{1F6E1}\u{FE0F} **You've been added as an admin of "${roomRow.name}"!**`,
                    `Manage it here: https://arcaid.app/${roomRow.slug}/admin`,
                ].join('\n');
                await sendDirectMessage(dmTarget, message, { type: 'admin_added' });
            } catch (err) {
                logError('Failed to send admin-added DM (non-fatal — admin grant still applies):', err);
            }
        })());

        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admins/discord):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Remove Discord admin from room
router.delete('/:roomId/admins/discord/:discordId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const targetDiscordId = req.params.discordId as string;
        const deleted = await AdminService.removeRoomDiscordAdmin(roomId, targetDiscordId);
        if (!deleted) return res.status(404).json({ error: 'Discord admin not found in this room' });

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'admin.discord_remove',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ discordUserId: targetDiscordId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admins/discord/:discordId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Admin Invites ---

// List pending invites
router.get('/:roomId/admins/invites', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const invites = await AdminService.getPendingInvites(req.params.roomId as string);
        res.json(invites);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admins/invites):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Create invite
router.post('/:roomId/admins/invites', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { display_name, discord_user } = req.body;
        if (!display_name || typeof display_name !== 'string' || display_name.trim().length === 0) {
            return res.status(400).json({ error: 'display_name is required' });
        }

        const roomId = req.params.roomId as string;
        const createdBy = req.user?.discordId || req.user?.localAdminId || 'unknown';

        // Resolve Discord user input (could be numeric ID or username/handle)
        let resolvedDiscordId: string | undefined;
        if (discord_user && typeof discord_user === 'string' && discord_user.trim()) {
            const { resolveDiscordUserId } = await import('../../utils/discord.js');
            const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
            const resolved = await resolveDiscordUserId(discord_user.trim(), guildId || undefined);
            if (!resolved) {
                return res.status(400).json({ error: `Could not find Discord user "${discord_user}". Try their numeric user ID instead.` });
            }
            resolvedDiscordId = resolved;
        }

        const invite = await AdminService.createInvite(
            roomId, display_name.trim(), createdBy, resolvedDiscordId
        );

        // If Discord user resolved, try to DM them
        let dmSent = false;
        if (resolvedDiscordId) {
            const room = await GameRoomService.getById(roomId);
            const roomName = room?.name || 'a game room';
            const baseUrl = req.headers.origin || `${req.protocol}://${req.get('host')}`;
            const inviteUrl = `${baseUrl}/invite/${invite.token}`;
            const { sendDirectMessage } = await import('../../utils/discord.js');
            dmSent = await sendDirectMessage(
                resolvedDiscordId,
                `You've been invited to join **${roomName}** on Arcaid as an admin!\n\nClick the link below to set up your account:\n${inviteUrl}\n\nThis invite expires in 48 hours.`
            );
        }

        res.json({ ...invite, dmSent });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admins/invites):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Cancel invite
router.delete('/:roomId/admins/invites/:inviteId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const deleted = await AdminService.cancelInvite(
            req.params.inviteId as string, req.params.roomId as string
        );
        if (!deleted) return res.status(404).json({ error: 'Invite not found' });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admins/invites/:inviteId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * DELETE /:roomId/admin/room — the room owner deletes their own room (Room
 * Settings → Danger zone). Same teardown as the super-admin
 * `DELETE /api/admin/rooms/:roomId` (`GameRoomService.delete`): room rows go,
 * players' Global Scoreboard history stays (origin unlinked). iScored boards
 * are NOT touched, as on the super-admin path.
 *
 * Who: the room's OWNER (`game_room_admins.role = 'owner'`) or a super admin.
 * A co-admin, a password (local) admin or an invited admin is refused
 * (403 OWNER_REQUIRED) — they were handed the room, not the right to end it.
 * A SUSPENDED room never reaches this handler for anyone but a super admin:
 * `roomVisibilityGate` (mounted on `/:roomId`) answers 403 ROOM_SUSPENDED, so
 * an owner cannot delete a room that is held for review.
 *
 * Body `{ confirm }` must equal the room's slug (case-insensitive): the
 * type-to-confirm the page asks for, re-checked here so no stray call deletes.
 */
router.delete('/:roomId/admin/room', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const room = await GameRoomService.getById(roomId);
        if (!room) return res.status(404).json({ error: 'Room not found' });

        const isSuper = req.user!.role === 'super_admin';
        if (!isSuper) {
            const discordId = req.user!.discordId;
            const db = await getDatabase();
            const row = discordId
                ? await db.get<{ role: string }>(
                    'SELECT role FROM game_room_admins WHERE game_room_id = ? AND discord_user_id = ?',
                    roomId, discordId,
                )
                : undefined;
            if (row?.role !== 'owner') {
                return res.status(403).json({ error: 'Only the room owner can delete this room.', code: 'OWNER_REQUIRED' });
            }
        }

        const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm.trim().toLowerCase() : '';
        if (confirm !== room.slug.toLowerCase()) {
            return res.status(400).json({ error: 'Type the room URL name to confirm.', code: 'CONFIRM_MISMATCH' });
        }

        // The room's activity log is deleted with it, so the generic admin-write
        // row (activityAdminMiddleware) has nowhere to go: mark it written. The
        // audit_log row below is the durable record.
        const activityStore = activityRequestContext.getStore();
        if (activityStore) activityStore.wrote = true;

        const deleted = await GameRoomService.delete(roomId);
        if (!deleted) return res.status(404).json({ error: 'Room not found' });

        // Its tournaments' maintenance crons are gone from the DB; drop them
        // from the live Scheduler too (as the tournament DELETE does).
        const { Scheduler } = await import('../../engine/Scheduler.js');
        await Scheduler.getInstance().reload();

        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'room.delete',
            target_type: 'room',
            target_id: roomId,
            details: JSON.stringify({ name: room.name, slug: room.slug, by: isSuper ? 'super_admin' : 'owner' }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        logInfo(`Room deleted by ${isSuper ? 'super admin' : 'owner'}: ${room.name} (${room.slug})`);

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/room):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Approval-room join requests (v2.39.0) ---

// Room-admin queue. ?status=pending (default) | resolved
// --- Identity claims (identity arc P1 + P4, 2026-08-18) ---
//
// Replaces the unguarded self-claim path in `/map-user`, which required
// Administrator only when mapping SOMEONE ELSE. A claim auto-approves only on a
// case-insensitive EXACT match against a name the claimant already answers to;
// everything else queues for a room mod. See IdentityClaimService.

/** Player: request an iScored name. Auto-approves or queues for review. */
router.post('/:roomId/identity/claims', writeLimiter, requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const userId = req.user!.discordId!;
        const requested = typeof req.body?.iscoredUsername === 'string' ? req.body.iscoredUsername : '';

        const { IdentityClaimService, ClaimError } = await import('../../services/IdentityClaimService.js');
        try {
            const outcome = await IdentityClaimService.claim(userId, roomId, requested);
            await AuditService.log({
                actor: userId,
                action: outcome.result === 'auto_approved' ? 'identity_claim.auto_approved' : 'identity_claim.requested',
                target_type: 'identity_claim',
                target_id: String((outcome as { claimId?: number }).claimId ?? requested),
                details: JSON.stringify({ roomId, iscoredUsername: requested, outcome }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });
            res.json(outcome);
        } catch (err) {
            if (err instanceof ClaimError) {
                // 409 for "you cannot have this", 400 for a malformed request.
                const status = err.code === 'INVALID_NAME' ? 400 : 409;
                return res.status(status).json({ error: err.message, reason: err.code });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/identity/claims):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Player: what this account can claim right now — aliases held and the cap. */
router.get('/:roomId/identity/claims/me', requireLinkedUser, async (req, res) => {
    try {
        const userId = req.user!.discordId!;
        const { IdentityClaimService, MAX_ALIASES } = await import('../../services/IdentityClaimService.js');
        const db = await getDatabase();
        const pending = await db.all(
            `SELECT id, iscored_username, requested_at FROM identity_claims
              WHERE claimant_user_id = ? AND status = 'pending' ORDER BY requested_at DESC`,
            userId,
        );
        res.json({
            aliasCount: await IdentityClaimService.aliasCount(userId),
            maxAliases: MAX_ALIASES,
            pending,
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/identity/claims/me):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Player: give up an iScored name they hold, to stay under the cap. */
router.delete('/:roomId/identity/aliases/:name', requireLinkedUser, requireNotBanned, async (req, res) => {
    try {
        const userId = req.user!.discordId!;
        const name = req.params.name as string;
        const { IdentityClaimService } = await import('../../services/IdentityClaimService.js');
        const removed = await IdentityClaimService.releaseAlias(userId, name);
        if (!removed) return res.status(404).json({ error: 'You do not hold that iScored name.' });
        await AuditService.log({
            actor: userId,
            action: 'identity_claim.released',
            target_type: 'identity_alias',
            target_id: name,
            details: JSON.stringify({ roomId: req.params.roomId, iscoredUsername: name }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/identity/aliases/:name):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Who decides, for a cooldown exception (A6). */
function decisionContext(req: Request) {
    return {
        by: { userId: req.user!.discordId ?? null, name: req.user!.username ?? null },
        via: 'web' as const,
        ip: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
        correlationId: req.correlationId || '',
    };
}

/** A6: the requests waiting for an answer in this room. */
router.get('/:roomId/admin/pick-exceptions', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CooldownOverrideService } = await import('../../services/CooldownOverrideService.js');
        res.json({ requests: await CooldownOverrideService.listPending(req.params.roomId as string) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/pick-exceptions):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** A6: the nav badge's count. */
router.get('/:roomId/admin/pick-exceptions/count', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { CooldownOverrideService } = await import('../../services/CooldownOverrideService.js');
        res.json({ count: await CooldownOverrideService.pendingCount(req.params.roomId as string) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/pick-exceptions/count):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** A6: allow or deny one request. The first admin wins; a later one hears who decided. */
router.post('/:roomId/admin/pick-exceptions/:id/decide', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    const { CooldownOverrideService, CooldownOverrideError } = await import('../../services/CooldownOverrideService.js');
    try {
        const validationResult = validate(DecidePickExceptionSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const result = await CooldownOverrideService.resolve({
            requestId: req.params.id as string, roomId: req.params.roomId as string,
            decision: validationResult.data.decision === 'allow' ? 'approved' : 'denied',
            ...decisionContext(req),
        });
        res.json(result);
    } catch (error) {
        if (error instanceof CooldownOverrideError) return res.status(error.httpStatus).json({ error: error.message, code: error.code });
        logError('API Error (POST rooms/:roomId/admin/pick-exceptions/:id/decide):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** A6: allow a queued pick once, with or without a request. */
router.post('/:roomId/admin/queued-picks/:gameId/allow-once', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    const { CooldownOverrideService, CooldownOverrideError } = await import('../../services/CooldownOverrideService.js');
    try {
        res.json(await CooldownOverrideService.allow({
            gameId: req.params.gameId as string, roomId: req.params.roomId as string, ...decisionContext(req),
        }));
    } catch (error) {
        if (error instanceof CooldownOverrideError) return res.status(error.httpStatus).json({ error: error.message, code: error.code });
        logError('API Error (POST rooms/:roomId/admin/queued-picks/:gameId/allow-once):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Mod queue: pending claims for this room. */
router.get('/:roomId/admin/identity-claims', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { IdentityClaimService } = await import('../../services/IdentityClaimService.js');
        res.json({ requests: await IdentityClaimService.listPending(req.params.roomId as string) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/identity-claims):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Mod queue badge count. */
router.get('/:roomId/admin/identity-claims/count', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { IdentityClaimService } = await import('../../services/IdentityClaimService.js');
        res.json({ count: await IdentityClaimService.pendingCount(req.params.roomId as string) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/identity-claims/count):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Mod queue: approve. Grants the alias globally — user_mappings has no room scope. */
router.post('/:roomId/admin/identity-claims/:id/approve', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const claimId = parseInt(req.params.id as string, 10);
        if (!Number.isFinite(claimId)) return res.status(400).json({ error: 'Invalid claim id' });
        const actor = req.user!.discordId || req.user!.username || 'admin';

        const { IdentityClaimService, ClaimError } = await import('../../services/IdentityClaimService.js');
        try {
            await IdentityClaimService.approve(claimId, roomId, actor);
        } catch (err) {
            if (err instanceof ClaimError) {
                return res.status(err.code === 'NOT_FOUND' ? 404 : 409).json({ error: err.message, reason: err.code });
            }
            throw err;
        }
        await AuditService.log({
            actor,
            action: 'identity_claim.approved',
            target_type: 'identity_claim',
            target_id: String(claimId),
            details: JSON.stringify({ roomId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/identity-claims/:id/approve):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** Mod queue: reject. */
router.post('/:roomId/admin/identity-claims/:id/reject', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const claimId = parseInt(req.params.id as string, 10);
        if (!Number.isFinite(claimId)) return res.status(400).json({ error: 'Invalid claim id' });
        const actor = req.user!.discordId || req.user!.username || 'admin';

        const { IdentityClaimService, ClaimError } = await import('../../services/IdentityClaimService.js');
        try {
            await IdentityClaimService.reject(claimId, roomId, actor);
        } catch (err) {
            if (err instanceof ClaimError) return res.status(404).json({ error: err.message, reason: err.code });
            throw err;
        }
        await AuditService.log({
            actor,
            action: 'identity_claim.rejected',
            target_type: 'identity_claim',
            target_id: String(claimId),
            details: JSON.stringify({ roomId }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        res.json({ ok: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/identity-claims/:id/reject):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/join-requests', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { JoinRequestService } = await import('../../services/JoinRequestService.js');
        const status = req.query.status === 'resolved' ? 'resolved' : 'pending';
        const rows = status === 'resolved'
            ? await JoinRequestService.listResolved(roomId)
            : await JoinRequestService.listPending(roomId);

        // Enrich with display_name/username/avatar so the admin queue doesn't
        // render bare IDs. v2.40.0 (D1): username is the fallback below
        // display_name — FE renders displayName ?? username ?? userId.
        const db = await getDatabase();
        const enriched = await Promise.all(rows.map(async (r) => {
            const profile = await db.get(
                `SELECT display_name, username, avatar_hash, avatar_url FROM user_profiles WHERE discord_user_id = ?`,
                r.user_id,
            );
            return {
                id: r.id,
                userId: r.user_id,
                status: r.status,
                requestedAt: r.requested_at,
                resolvedAt: r.resolved_at,
                resolvedBy: r.resolved_by,
                displayName: profile?.display_name ?? null,
                username: profile?.username ?? null,
                avatarUrl: profile?.avatar_url ?? null,
                avatarHash: profile?.avatar_hash ?? null,
            };
        }));
        res.json(enriched);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/join-requests):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/join-requests/count', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { JoinRequestService } = await import('../../services/JoinRequestService.js');
        const pending = await JoinRequestService.countPending(req.params.roomId as string);
        res.json({ pending });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/join-requests/count):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/join-requests/:id/approve', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const id = parseInt(req.params.id as string, 10);
        if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid request id' });
        const resolvedBy = req.user?.discordId || req.user?.localAdminId || 'unknown';
        const { JoinRequestService } = await import('../../services/JoinRequestService.js');
        const ok = await JoinRequestService.approve(roomId, id, resolvedBy);
        if (!ok) return res.status(404).json({ error: 'Join request not found or already resolved' });

        // No approve-notification this release, by design (approval-rooms
        // contract D2): none of the 5 existing NotificationType values
        // ('tournamentWin' | 'turnToPick' | 'tournamentStarting' |
        // 'rankDethroned' | 'friendScore') fits "you've been approved to join
        // a room", and the contract explicitly says not to invent a 6th here.
        // A raw unconditional DM (bypassing NotificationService) was
        // considered and rejected — every existing DM path is opt-in/rate-
        // limited via NotificationService, and a bespoke DM here would ignore
        // a user's notification prefs. Deferred; add a real notification type
        // in a future release if this is field-requested.
        res.json({ success: true });
    } catch (error) {
        // v2.49.0 fix-round (#4) — JoinRequestService.approve's defensive
        // ban re-check throws a typed USER_BANNED error rather than a plain
        // false, so it can be distinguished from "not found" (404).
        const code = (error as Error & { code?: string })?.code;
        if (code === 'USER_BANNED') {
            return res.status(403).json({ error: (error as Error).message });
        }
        logError('API Error (POST rooms/:roomId/admin/join-requests/:id/approve):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/join-requests/:id/deny', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const id = parseInt(req.params.id as string, 10);
        if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid request id' });
        const resolvedBy = req.user?.discordId || req.user?.localAdminId || 'unknown';
        const { JoinRequestService } = await import('../../services/JoinRequestService.js');
        const ok = await JoinRequestService.deny(roomId, id, resolvedBy);
        if (!ok) return res.status(404).json({ error: 'Join request not found or already resolved' });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/join-requests/:id/deny):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Room-tier bans (v2.49.0, docs/contracts/room-bans-contract.md) ---
// v2.49.0 fix-round (#2) — NOT auto-audited. The app-level auditLog
// middleware (server.ts `app.use('/api/', auditLog)`) is mounted BEFORE the
// routers, so it runs before `requireAuth` has set `req.user` and early-
// returns without ever wrapping `res.json` — this is already documented at
// global.ts ~449-451 for the same reason. Every write below calls
// `AuditService.log` explicitly (mirrors global.ts's `account.delete`
// pattern). See ROADMAP.md ("Player Self-Service + Moderation") for the note
// that this is a repo-wide gap, not something this PR is scoped to fix
// wholesale.

// Active + lifted bans scoped to THIS room only (not global bans — those
// stay on the super-admin Reports "Bans" tab). Enriched with resolved
// display names (ScoreReportService.listBans' LEFT JOIN user_profiles). GET,
// so no requireNotBanned — matches the sibling GET .../admin/join-requests
// and GET .../admins, neither of which gates reads on the actor's own ban
// status.
router.get('/:roomId/admin/bans', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { ScoreReportService } = await import('../../services/ScoreReportService.js');
        const bans = await ScoreReportService.listBans(false, roomId);
        res.json(bans);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/bans):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Ban a Discord/Google identity out of THIS room. Decision 1 (contract):
// banning strips the room_members row and blocks re-join/join-request while
// active (requireNotBanned, now room-aware, enforces the latter for free).
// Decision 2: Arcaid-side only — no Discord guild kick.
//
// v2.49.0 fix-round (#8) — gated with requireNotBanned (a globally-banned
// room admin must not be able to issue room bans, same as every other
// per-submit/content-write route in this router).
router.post('/:roomId/admin/bans', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const validationResult = validate(CreateBanSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { discordUserId, durationDays, reason, contentAction } = validationResult.data;
        const roomId = req.params.roomId as string;

        // Same guard as the global ban routes (admin.ts) — an iscored:*
        // synthetic id has no login identity behind it, so a ban row naming
        // one can never match a real session.
        if (discordUserId.startsWith('iscored:')) {
            return res.status(400).json({
                error: "Cannot ban an iScored-synced name — it has no login identity to ban.",
            });
        }

        // v2.49.0 fix-round (#3) — target-guard checks now use the FULL
        // link-graph expansion (`BanService.expandIdentityCandidates`), not
        // just `IN (raw, canonical)`. Ban enforcement (`BanService.isIdentityBanned`)
        // already checks the whole graph, so a super admin or room admin
        // holding a grant on a linked `google:*` alias (reachable via
        // POST /:roomId/admins/discord, which accepts a pasted google id —
        // `IdentityLinkService.createLink` never normalizes `super_admins`)
        // was bannable out of a room the narrower check missed.
        const { BanService } = await import('../../services/BanService.js');
        const targetCandidates = await BanService.expandIdentityCandidates(discordUserId);

        // Self-ban guard — candidate-set overlap covers "actor and target
        // resolve to the same identity via any linked alias", not just an
        // exact raw/canonical match.
        const actorId = req.user!.discordId;
        if (actorId) {
            const actorCandidates = await BanService.expandIdentityCandidates(actorId);
            if (actorId === discordUserId || actorCandidates.some(c => targetCandidates.includes(c))) {
                return res.status(400).json({ error: 'You cannot ban your own account.' });
            }
        }

        // Cannot ban a super admin — that's a super-admin matter, not a room one.
        let isSuper = false;
        for (const candidate of targetCandidates) {
            if (await AdminService.isSuperAdmin(candidate)) { isSuper = true; break; }
        }
        if (isSuper) {
            return res.status(403).json({ error: 'Cannot ban a super admin. Escalate to a super admin instead.' });
        }

        // Cannot ban a room admin of THIS room — admin misbehavior is a
        // super-admin matter, not something a fellow room admin can act on.
        const db = await getDatabase();
        const candidatePlaceholders = targetCandidates.map(() => '?').join(', ');
        const isRoomAdminOfThisRoom = await db.get(
            `SELECT 1 FROM game_room_admins WHERE game_room_id = ? AND discord_user_id IN (${candidatePlaceholders})`,
            roomId, ...targetCandidates,
        );
        if (isRoomAdminOfThisRoom) {
            return res.status(403).json({ error: 'Cannot ban a room admin of this room. Remove their admin role first, or escalate to a super admin.' });
        }

        const { ScoreReportService } = await import('../../services/ScoreReportService.js');
        const { RoomMembershipService } = await import('../../services/RoomMembershipService.js');
        const actorLabel = req.user!.discordId || req.user!.username || 'admin';

        // v2.49.0 fix-round (#5, #6) — pre-flight dup-ban check + ban insert +
        // membership strip + pending-join-request denial (#4) all share one
        // transaction: two sequential awaits with no shared transaction meant
        // a `removeMember` throw left a committed ban behind a 500, and a
        // retry of that 500 could then write a SECOND active ban row for the
        // same (identity, room) — the pre-flight closes that race by running
        // inside the same transaction as the insert, not just before it.
        await db.exec('BEGIN TRANSACTION');
        let ban;
        try {
            const dupCheck = await db.get(
                `SELECT 1 FROM user_bans
                  WHERE discord_user_id IN (${candidatePlaceholders}) AND game_room_id = ?
                    AND lifted_at IS NULL
                    AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
                  LIMIT 1`,
                ...targetCandidates, roomId,
            );
            if (dupCheck) {
                await db.exec('ROLLBACK');
                return res.status(409).json({ error: 'That player is already banned from this room.' });
            }

            ban = await ScoreReportService.ban(discordUserId, actorLabel, durationDays ?? null, reason, roomId, contentAction ?? 'hide');

            // Decision 1 — banning strips membership immediately (they're no
            // longer a member; lifting the ban does NOT auto-restore it, they
            // can re-join).
            await RoomMembershipService.removeMember(discordUserId, roomId);

            // v2.49.0 fix-round (#4) — a pending join request must not survive
            // the ban and later get approved into re-admitting a banned user.
            // Denied across the full candidate set, since enforcement treats
            // every linked alias as equally banned in this room.
            await db.run(
                `UPDATE join_requests SET status = 'denied', resolved_at = datetime('now'), resolved_by = ?
                  WHERE game_room_id = ? AND status = 'pending' AND user_id IN (${candidatePlaceholders})`,
                actorLabel, roomId, ...targetCandidates,
            );

            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK').catch(() => {});
            throw err;
        }

        // v2.49.0 fix-round (#2) — explicit audit call, see header comment.
        await AuditService.log({
            actor: actorLabel,
            action: 'room.ban',
            target_type: 'user',
            target_id: discordUserId,
            details: JSON.stringify({ roomId, durationDays: durationDays ?? null, reason: reason ?? null }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.status(201).json(ban);
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/bans):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Lift a room ban — must belong to THIS room (404 otherwise; a room admin
// can't lift a ban scoped to a different room, or a global ban).
//
// v2.49.0 fix-round (#8) — gated with requireNotBanned, same rationale as
// the ban route above.
router.post('/:roomId/admin/bans/:banId/lift', requireAuth, requireRoomAccess('roomId'), requireNotBanned, async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const banId = req.params.banId as string;
        const { ScoreReportService } = await import('../../services/ScoreReportService.js');
        const ban = await ScoreReportService.getBanById(banId);
        if (!ban || ban.game_room_id !== roomId) {
            return res.status(404).json({ error: 'Ban not found in this room' });
        }
        const actorLabel = req.user!.discordId || req.user!.username || 'admin';
        const result = await ScoreReportService.lift(banId, actorLabel);
        if (!result.lifted) return res.status(404).json({ error: 'Ban not found or already lifted' });

        // v2.49.0 fix-round (#2) — explicit audit call, see header comment.
        await AuditService.log({
            actor: actorLabel,
            action: 'room.unban',
            target_type: 'user',
            target_id: ban.discord_user_id,
            details: JSON.stringify({ roomId, banId, restoredCount: result.restoredCount, stillHiddenCount: result.stillHiddenCount }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true, restoredCount: result.restoredCount, stillHiddenCount: result.stillHiddenCount });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/bans/:banId/lift):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Member picker (v2.39.0) — provider-agnostic list of current room members for
// the "add admin" picker in Settings, replacing raw-ID pasting as the primary
// flow (the text/ID input stays as an advanced fallback).
router.get('/:roomId/admin/members', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        // `up.display_name` alone is the USER-CHOSEN global name, which almost
        // nobody sets — so the picker rendered raw Discord snowflakes for most
        // of the roster (owner bug, 2026-08-20). Resolve the same way every
        // other player-name surface does: global display name, then the provider
        // username stored on every login, then the room's own claimed name.
        // `username` ships alongside so the FE can disambiguate two members who
        // resolve to the same label.
        // v2.162.2 — the earliest iScored alias is the last leg before the raw
        // id, same as the shared `resolveUserLabels` rule.
        const memberLabel = `COALESCE(NULLIF(TRIM(up.display_name), ''), NULLIF(TRIM(up.username), ''), NULLIF(TRIM(rm.display_name), ''),
            (SELECT um.iscored_username FROM user_mappings um WHERE um.discord_user_id = rm.user_id ORDER BY um.created_at ASC LIMIT 1))`;
        const rows = await db.all(
            `SELECT rm.user_id AS userId, rm.joined_at AS joinedAt, rm.source AS source,
                    ${memberLabel} AS displayName, up.username AS username,
                    up.avatar_hash AS avatarHash, up.avatar_url AS avatarUrl
             FROM room_members rm
             LEFT JOIN user_profiles up ON up.discord_user_id = rm.user_id
             WHERE rm.room_id = ?
             ORDER BY COALESCE(${memberLabel}, rm.user_id) COLLATE NOCASE ASC`,
            roomId,
        );
        res.json(rows);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/members):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Guild-wide member search for the "Add Discord Admin" typeahead
// (feature/admin-users-card Task B) — the admin-gated twin of the
// player-facing nominee typeahead above (`GET /:roomId/guild-members/search`).
// `/admin/members` only lists people already in the room's roster; this lets
// a room admin promote ANY member of the linked Discord guild, joined or not.
// Same never-500 contract as its player-facing twin: any failure (short
// query, no linked guild, resolver throw) degrades to `{ members: [] }`.
router.get('/:roomId/admin/guild-members/search', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const raw = (req.query.q as string) || '';
        const q = raw.trim().replace(/^@/, '');
        if (q.length < 2) return res.json({ members: [] });

        const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
        if (!guildId) return res.json({ members: [] });

        const { searchGuildMembers } = await import('../../services/DiscordNicknameResolver.js');
        const members = await searchGuildMembers(guildId, q);
        res.json({ members });
    } catch (error) {
        logWarn(`API Error (GET rooms/:roomId/admin/guild-members/search): ${error instanceof Error ? error.message : String(error)}`);
        res.json({ members: [] });
    }
});

// Text channels of the room's linked guild — the picker behind Room Settings →
// Discord → Arcaid Chat Responses → Allowed channels (v2.125.0).
//
// Unlike its guild-members siblings above, this one does NOT degrade silently
// to an empty list: an admin looking at an empty channel picker needs to know
// WHY (no guild linked / bot not in the server / gateway down), because each
// has a different fix and the UI has a paste-an-ID fallback either way. So the
// three failure modes are 400s with distinct copy.
router.get('/:roomId/admin/discord/channels', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
        if (!guildId) {
            return res.status(400).json({
                error: 'This room has no Discord server linked yet. Set the Guild ID above first.',
            });
        }

        const { getDiscordClient } = await import('../../discord/DiscordClient.js');
        const client = getDiscordClient();
        if (!client || !client.isReady()) {
            return res.status(400).json({
                error: "The Discord bot isn't connected right now, so its channel list is unavailable. Paste a channel ID instead, or try again shortly.",
            });
        }
        if (!client.isInGuild(guildId)) {
            return res.status(400).json({
                error: "The bot isn't a member of that Discord server, so it can't list its channels. Invite it, then reload this page.",
            });
        }

        // `?forums=1` (v2.221.0, E8): the announcement-channel picker also
        // offers forums, which get a new post per message.
        const includeForums = req.query.forums === '1';
        res.json({ channels: client.listGuildTextChannels(guildId, { includeForums }) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/discord/channels):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.213.0 - the linked guild's roles, for the "Discord role required" join
// policy picker in room Settings. Unlike the channel list above this never
// 400s: when there is no guild, the bot is offline or not in the guild it
// answers an empty list plus a `message`, and the page falls back to a plain
// role-id field.
router.get('/:roomId/admin/discord/roles', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
        if (!guildId) {
            return res.json({ roles: [], message: 'This room has no Discord server linked yet. Set the Guild ID first.' });
        }
        const { getDiscordClient } = await import('../../discord/DiscordClient.js');
        const client = getDiscordClient();
        if (!client || !client.isReady()) {
            return res.json({ roles: [], message: "The Discord bot isn't connected right now. Paste role IDs instead, or try again shortly." });
        }
        if (!client.isInGuild(guildId)) {
            return res.json({ roles: [], message: "The bot isn't a member of that Discord server, so it can't list its roles. Invite it, or paste role IDs." });
        }
        res.json({ roles: client.listGuildRoles(guildId) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/discord/roles):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// The responses a room admin can tick one by one (Room Settings -> Discord ->
// Arcaid Chat Responses). The LIST is global and super-admin owned; this is a
// read-only view of it for room admins: keywords and a preview of the reply,
// which is what the bot already says in their server.
router.get('/:roomId/admin/chat-responses', requireAuth, requireRoomAccess('roomId'), async (_req, res) => {
    try {
        res.json({ entries: await listChatResponseOptions() });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/chat-responses):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// v2.217.0 (E7) - the bot's LIVE registered slash commands, for the
// "Slash commands" policy editor in room Settings (DISCORD_COMMAND_POLICY).
// Degrades like /roles above: 200 with an empty list plus a message.
router.get('/:roomId/admin/discord/commands', requireAuth, requireRoomAccess('roomId'), async (_req, res) => {
    try {
        const { getDiscordClient } = await import('../../discord/DiscordClient.js');
        const client = getDiscordClient();
        if (!client || !client.isReady()) {
            return res.json({
                commands: [],
                message: "The Discord bot isn't connected right now, so the command list is unavailable. Try again shortly.",
            });
        }
        res.json({ commands: client.listCommands() });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/discord/commands):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Game Style Assignment ---

// Assign a catalogue style to a game
router.put('/:roomId/admin/games/:gameId/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignStyleSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        const { catalogueStyleId, headerDisabled, bgZoom, bgPosX, bgPosY } = validationResult.data;

        // Verify game belongs to this room
        const db = await getDatabase();
        const game = await db.get(
            `SELECT g.id FROM games g
             JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ? AND t.game_room_id = ?`,
            req.params.gameId as string, req.params.roomId as string
        );
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        const assigned = await StyleCatalogueService.assignToGame(
            req.params.gameId as string, catalogueStyleId, headerDisabled, { bgZoom, bgPosX, bgPosY }
        );
        if (!assigned) return res.status(404).json({ error: 'Style not found' });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/games/:gameId/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Remove style from a game
router.delete('/:roomId/admin/games/:gameId/style', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');

        // Verify game belongs to this room
        const db = await getDatabase();
        const game = await db.get(
            `SELECT g.id FROM games g
             JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ? AND t.game_room_id = ?`,
            req.params.gameId as string, req.params.roomId as string
        );
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        await StyleCatalogueService.removeFromGame(req.params.gameId as string);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/games/:gameId/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Assign a style image (logo/background/both) to an active game
router.put('/:roomId/admin/games/:gameId/image', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignImageSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { styleId, imageType, bgZoom, bgPosX, bgPosY } = validationResult.data;
        const gameId = req.params.gameId as string;

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        const result = await StyleCatalogueService.assignImageToGame(gameId, styleId, imageType);
        if (!result.ok) return res.status(400).json({ error: result.error });
        // Framing rides along with the image choice — the picker sends both,
        // and this is the branch it takes for a background-only assignment.
        await StyleCatalogueService.setGameBgFraming(gameId, { bgZoom, bgPosX, bgPosY });

        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/games/:gameId/image):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Background framing only, on an active/pinned game (v2.122.1).
//
// The style/image endpoints can only carry framing beside a style id, so a card
// whose background is plain catalogue art could never be zoomed or dragged —
// the editor had to grey Apply out and say so. This writes the three framing
// columns and NOTHING else: style ids, the header flag and the library row are
// untouched.
//
// LEFT JOIN tournaments, not the INNER JOIN its siblings use: a PINNED row has
// tournament_id IS NULL and owns its room through games.game_room_id, and those
// cards are framable like any other.
router.put('/:roomId/admin/games/:gameId/framing', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignFramingSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { bgZoom, bgPosX, bgPosY } = validationResult.data;
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;

        const db = await getDatabase();
        const game = await db.get(
            `SELECT g.id, g.game_room_id, t.game_room_id as tournament_room_id
             FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE g.id = ?`,
            gameId
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });
        const ownedByRoom = game.tournament_room_id === roomId || game.game_room_id === roomId;
        if (!ownedByRoom) return res.status(404).json({ error: 'Game not found in this room' });

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        await StyleCatalogueService.setGameBgFraming(gameId, { bgZoom, bgPosX, bgPosY });

        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);
        const { emitLeaderboardUpdated } = await import('../websocket.js');
        emitLeaderboardUpdated(roomId, { gameId });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/admin/games/:gameId/framing):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Background framing only, as the room's library default (v2.122.1). UPSERTs:
// the overlay row is normally created by a style assignment, and a game framed
// on its plain catalogue art may not have one yet.
router.put('/:roomId/game_library/:name/framing', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignFramingSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { bgZoom, bgPosX, bgPosY } = validationResult.data;
        const roomId = req.params.roomId as string;
        const gameName = req.params.name as string;

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        await StyleCatalogueService.setLibraryFramingOnly(roomId, gameName, { bgZoom, bgPosX, bgPosY });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/game_library/:name/framing):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Assign a style image (logo/background/both) as room library default
router.put('/:roomId/game_library/:name/image', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const validationResult = validate(AssignImageSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { styleId, imageType, bgZoom, bgPosX, bgPosY } = validationResult.data;
        const roomId = req.params.roomId as string;
        const gameName = req.params.name as string;

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        const result = await StyleCatalogueService.assignImageToLibrary(roomId, gameName, styleId, imageType);
        if (!result.ok) return res.status(400).json({ error: result.error });
        await StyleCatalogueService.setLibraryBgFraming(roomId, gameName, { bgZoom, bgPosX, bgPosY });
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PUT rooms/:roomId/game_library/:name/image):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Get games for the "Apply to Game" picker (leaderboard games + catalogue games)
router.get('/:roomId/admin/games-for-picker', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');

        const leaderboards = await LeaderboardService.getActiveLeaderboards(roomId);
        const leaderboardGames = leaderboards.map(lb => ({
            gameId: lb.gameId,
            gameName: lb.gameName,
            tournamentName: lb.tournamentName,
            gameStatus: lb.gameStatus,
        }));

        const db = await getDatabase();
        const catalogueRows = await db.all(
            `SELECT name FROM global_games WHERE status = 'approved' GROUP BY LOWER(name) ORDER BY name`
        );
        const leaderboardNames = new Set(leaderboardGames.map(g => g.gameName.toLowerCase()));
        const libraryOnly = catalogueRows
            .filter((g: any) => !leaderboardNames.has(String(g.name).toLowerCase()))
            .map((g: any) => ({ gameName: g.name }));

        res.json({ leaderboardGames, libraryGames: libraryOnly });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/games-for-picker):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Upload a custom style to the global catalogue (room admins can contribute)
router.post('/:roomId/admin/styles/upload', requireAuth, requireRoomAccess('roomId'), requireNotBanned, withUploadErrors(roomAssetUpload.fields([
    { name: 'background', maxCount: 1 },
    { name: 'header', maxCount: 1 },
])), async (req, res) => {
    try {
        const validationResult = validate(StyleUploadSchema, req.body);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });

        const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
        const bgFile = files?.background?.[0];
        const headerFile = files?.header?.[0];
        if (!bgFile && !headerFile) {
            return res.status(400).json({ error: 'At least one image (background or header) is required' });
        }

        // S11: magic-byte validation on each present upload before persisting.
        if (bgFile && !isAllowedImage(bgFile.buffer)) {
            return res.status(400).json({ error: 'Invalid image file' });
        }
        if (headerFile && !isAllowedImage(headerFile.buffer)) {
            return res.status(400).json({ error: 'Invalid image file' });
        }

        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        const id = await StyleCatalogueService.createCustom({
            name: validationResult.data.name,
            author: validationResult.data.author,
            notes: validationResult.data.notes,
            backgroundBuffer: bgFile?.buffer,
            headerBuffer: headerFile?.buffer,
        });

        const style = await StyleCatalogueService.getById(id);

        // Log activity event
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(req.params.roomId as string, 'style_uploaded', {
            styleId: id,
            styleName: validationResult.data.name,
        }).catch(() => {});

        res.status(201).json({ success: true, style });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/styles/upload):', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Style upload failed' });
    }
});

// Wipe a player's record on a game (admin). Removes the submissions row and
// every score_history row on THIS card (`scoreOnCardSql`) so the tournament leaderboard recompute
// (which reads score_history filtered by submitted_during_tournament_id since
// v2.1.0) actually reflects the deletion. Works on tournament games AND
// pin-to-scoreboard games (tournament_id IS NULL — ADR 0005).
router.delete('/:roomId/admin/games/:gameId/submissions/:submissionId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const submissionId = req.params.submissionId as string;
        const db = await getDatabase();

        // Verify game belongs to this room. LEFT JOIN tournaments so pinned
        // rows (tournament_id IS NULL) match via games.game_room_id directly.
        const game = await db.get(
            `SELECT g.id, g.name, g.game_room_id, g.tournament_id, t.game_room_id as tournament_room_id
             FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE g.id = ?`,
            gameId
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });
        const ownedByRoom = game.tournament_room_id === roomId || game.game_room_id === roomId;
        if (!ownedByRoom) return res.status(404).json({ error: 'Game not found in this room' });

        // Verify submission exists and belongs to this game
        const submission = await db.get(
            'SELECT id, iscored_username, score, photo_url FROM submissions WHERE id = ? AND game_id = ?',
            submissionId, gameId
        );
        if (!submission) return res.status(404).json({ error: 'Submission not found' });

        // B47: this player's scores on this card only. Their scores of the same
        // table in another tournament, another run or free play stay.
        const onThisCard = `game_room_id = ? AND LOWER(iscored_username) = LOWER(?)
               AND EXISTS (SELECT 1 FROM games g WHERE g.id = ? AND ${scoreOnCardSql('score_history', 'g')})`;
        const onThisCardParams = [roomId, submission.iscored_username, gameId];

        // S12: collect the score-photo files referenced by the rows we're about
        // to delete (the submissions row + the score_history sweep) so they can
        // be unlinked from disk after the rows are gone. Predicate mirrors the
        // score_history DELETE below so no per-attempt photo is missed.
        const photoRows = await db.all(
            `SELECT photo_url FROM score_history
             WHERE ${onThisCard}
               AND photo_url LIKE '/api/score-photos/%'`,
            ...onThisCardParams
        );
        const photoUrls: Array<string | null | undefined> = [
            submission.photo_url,
            ...photoRows.map((r: any) => r.photo_url),
        ];

        // v2.156.0 (ADR 0024) — every AUTO-POSTED row ('vpx' / 'atgames') this
        // sweep is about to remove gets its play-scoped tombstone FIRST, or
        // the cabinet's next replay / the next AtGames pull re-creates it.
        // Same predicate as the DELETE below.
        const cardRows = await db.all(
            `SELECT source, submitted_by_user_id, discord_user_id, game_name, score, created_at, game_room_id
             FROM score_history
             WHERE ${onThisCard}`,
            ...onThisCardParams
        );
        const autoRows = cardRows.filter((r: any) => isAutoScoreSource(r.source));
        if (autoRows.length > 0) {
            const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
            const wipeActor = req.user!.discordId || req.user!.username || 'admin';
            for (const autoRow of autoRows) {
                await ScoreHistoryService.recordAutoSuppressionForRow(autoRow, wipeActor);
            }
        }

        // Delete the submissions row + all matching score_history rows. Without
        // the score_history sweep the tournament leaderboard recompute (reads
        // score_history) puts the score right back on next render.
        await db.run('DELETE FROM submissions WHERE id = ?', submissionId);
        const historyDelete = await db.run(
            `DELETE FROM score_history WHERE ${onThisCard}`,
            ...onThisCardParams
        );

        // S12: unlink the collected photo files now that their score rows are
        // gone (best-effort, never throws). A surviving community_scores row
        // could still reference the same file, but wiping the player's scores
        // is meant to drop their evidence too and a missing image degrades
        // gracefully. A photo another board's score still shows stays.
        const stillShown = new Set((await db.all<Array<{ photo_url: string }>>(
            'SELECT DISTINCT photo_url FROM score_history WHERE game_room_id = ? AND photo_url IS NOT NULL', roomId)).map(r => r.photo_url));
        const photosDeleted = deleteScorePhotoFiles(photoUrls.filter(url => !url || !stillShown.has(url)));

        // Tombstone for the sync poller. Without this, the next iScored poll
        // (~30s) re-creates the score because iScored still holds the player's
        // best. We MAX against any existing suppression so repeat admin
        // deletions never lower the threshold. An auto-posted score was never on
        // iScored, so it is not that best (ADR 0024); `submission.score` counts
        // when no such row explains it.
        const iscoredBest = Math.max(
            ...cardRows.filter((r: any) => !isAutoScoreSource(r.source)).map((r: any) => r.score),
            ...(autoRows.some((r: any) => r.score === submission.score) ? [] : [submission.score]),
        );
        if (Number.isFinite(iscoredBest)) await db.run(
            `INSERT INTO deleted_score_suppressions
                (game_id, iscored_username_lower, suppressed_score, deleted_at, deleted_by_user_id)
             VALUES (?, LOWER(?), ?, datetime('now'), ?)
             ON CONFLICT(game_id, iscored_username_lower) DO UPDATE SET
                suppressed_score = MAX(suppressed_score, excluded.suppressed_score),
                deleted_at = datetime('now'),
                deleted_by_user_id = excluded.deleted_by_user_id`,
            gameId, submission.iscored_username, iscoredBest,
            req.user!.discordId || req.user!.username || 'admin'
        );

        // Invalidate leaderboard cache + broadcast so every open Scoreboard /
        // admin Leaderboard / Game Detail page repaints without a manual
        // reload.
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);
        const { emitLeaderboardUpdated } = await import('../websocket.js');
        emitLeaderboardUpdated(req.params.roomId as string, { gameId });

        // Log activity event
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'score_deleted', {
            gameId,
            player: submission.iscored_username,
            score: submission.score,
            historyRowsRemoved: historyDelete.changes ?? 0,
        }).catch(() => {});

        // Explicit audit write — auditMiddleware does NOT fire on router
        // routes. "Wipe player from game" — the reference moderation action
        // for this endpoint family (CLAUDE.md "Per-row score moderation").
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || 'admin',
            action: 'submission.wipe',
            target_type: 'submission',
            target_id: submissionId,
            details: JSON.stringify({
                roomId, gameId, player: submission.iscored_username, score: submission.score,
                historyRowsRemoved: historyDelete.changes ?? 0,
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        logInfo(`Admin deleted submission ${submissionId} (${submission.iscored_username}: ${submission.score}) from game ${gameId}; ${historyDelete.changes ?? 0} history rows removed, ${photosDeleted} photo(s) unlinked`);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/games/:gameId/submissions/:submissionId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// List deleted-score suppressions (tombstones) for a game in a room (admin).
// Mirrors the wipe-player endpoint's auth + room-ownership gate so a room admin
// only ever sees tombstones for games their room owns. Read-only — the global
// auditLog skips GETs.
router.get('/:roomId/admin/games/:gameId/suppressions', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const db = await getDatabase();

        // Verify game belongs to this room. LEFT JOIN tournaments so pinned
        // rows (tournament_id IS NULL) match via games.game_room_id directly.
        const game = await db.get(
            `SELECT g.id, g.game_room_id, g.tournament_id, t.game_room_id as tournament_room_id
             FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE g.id = ?`,
            gameId
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });
        const ownedByRoom = game.tournament_room_id === roomId || game.game_room_id === roomId;
        if (!ownedByRoom) return res.status(404).json({ error: 'Game not found in this room' });

        const rows = await db.all(
            `SELECT game_id, iscored_username_lower, suppressed_score, deleted_at, deleted_by_user_id
             FROM deleted_score_suppressions
             WHERE game_id = ?
             ORDER BY deleted_at DESC`,
            gameId
        );
        res.json({
            suppressions: rows.map(r => ({
                gameId: r.game_id,
                username: r.iscored_username_lower,
                suppressedScore: r.suppressed_score,
                deletedAt: r.deleted_at,
                deletedBy: r.deleted_by_user_id,
            })),
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/games/:gameId/suppressions):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Remove one deleted-score suppression tombstone for a game in a room (admin).
// The composite PK (game_id, iscored_username_lower) has no surrogate id, so the
// DELETE targets BOTH columns to clear exactly one row (game_id alone would wipe
// every tombstone for the game). Once gone, the sync poller re-imports the
// player's iScored score on its next ~30s cycle (subject to the score > existing
// check). NOT auto-audited — the app-level auditLog middleware is mounted
// before this router's requireAuth sets req.user (see ROADMAP.md "Audit"; a
// prior version of this comment claimed otherwise); audited explicitly below.
router.delete('/:roomId/admin/games/:gameId/suppressions/:username', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const username = req.params.username as string;
        const db = await getDatabase();

        const game = await db.get(
            `SELECT g.id, g.game_room_id, g.tournament_id, t.game_room_id as tournament_room_id
             FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE g.id = ?`,
            gameId
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });
        const ownedByRoom = game.tournament_room_id === roomId || game.game_room_id === roomId;
        if (!ownedByRoom) return res.status(404).json({ error: 'Game not found in this room' });

        const result = await db.run(
            `DELETE FROM deleted_score_suppressions
             WHERE game_id = ? AND iscored_username_lower = LOWER(?)`,
            gameId, username
        );
        if ((result.changes ?? 0) === 0) return res.status(404).json({ error: 'Suppression not found' });

        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'score_suppression_cleared', { gameId, player: username }).catch(() => {});

        // Explicit audit write — see header comment above. Reverses a prior
        // moderation action (un-suppresses a deleted score).
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'submission.unsuppress',
            target_type: 'game',
            target_id: gameId,
            details: JSON.stringify({ roomId, player: username }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE rooms/:roomId/admin/games/:gameId/suppressions/:username):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Get style for a game
router.get('/:roomId/games/:gameId/style', async (req, res) => {
    try {
        const { StyleCatalogueService } = await import('../../services/StyleCatalogueService.js');
        const result = await StyleCatalogueService.getGameStyle(req.params.gameId as string);
        if (!result) return res.json({ style: null });
        res.json(result);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/games/:gameId/style):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// --- Asset Upload Endpoints ---

// Upload background image
router.post('/:roomId/admin/upload/background', requireAuth, requireRoomAccess('roomId'), withUploadErrors(roomAssetUpload.single('file')), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'No file uploaded' });
        // S11: reject non-image bytes before persisting (client MIME is spoofable).
        if (!isAllowedImage(file.buffer)) return res.status(400).json({ error: 'Invalid image file' });

        const ext = (file.mimetype === 'image/png' || file.mimetype === 'image/apng') ? 'png' : file.mimetype === 'image/webp' ? 'webp' : 'jpg';
        const dir = path.join(process.cwd(), 'data', 'room-assets', roomId);
        fs.mkdirSync(dir, { recursive: true });

        // Remove any existing background files
        for (const f of fs.readdirSync(dir).filter(f => f.startsWith('background.'))) {
            fs.unlinkSync(path.join(dir, f));
        }

        const filename = `background.${ext}`;
        fs.writeFileSync(path.join(dir, filename), file.buffer);

        const url = `/api/room-assets/${roomId}/${filename}?v=${Date.now()}`;
        await GameRoomSettingsService.set(roomId, 'SCOREBOARD_BG_URL', url);
        res.json({ success: true, url });
    } catch (error) {
        logError('API Error (POST upload/background):', error);
        res.status(500).json({ error: 'Upload failed' });
    }
});

// Delete background image
router.delete('/:roomId/admin/upload/background', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const dir = path.join(process.cwd(), 'data', 'room-assets', roomId);
        if (fs.existsSync(dir)) {
            for (const f of fs.readdirSync(dir).filter(f => f.startsWith('background.'))) {
                fs.unlinkSync(path.join(dir, f));
            }
        }
        await GameRoomSettingsService.delete(roomId, 'SCOREBOARD_BG_URL');
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE upload/background):', error);
        res.status(500).json({ error: 'Delete failed' });
    }
});

// Upload logo image
router.post('/:roomId/admin/upload/logo', requireAuth, requireRoomAccess('roomId'), withUploadErrors(roomAssetUpload.single('file')), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'No file uploaded' });
        // S11: reject non-image bytes before persisting (client MIME is spoofable).
        if (!isAllowedImage(file.buffer)) return res.status(400).json({ error: 'Invalid image file' });

        const ext = (file.mimetype === 'image/png' || file.mimetype === 'image/apng') ? 'png' : file.mimetype === 'image/webp' ? 'webp' : 'jpg';
        const dir = path.join(process.cwd(), 'data', 'room-assets', roomId);
        fs.mkdirSync(dir, { recursive: true });

        // Remove any existing logo files
        for (const f of fs.readdirSync(dir).filter(f => f.startsWith('logo.'))) {
            fs.unlinkSync(path.join(dir, f));
        }

        const filename = `logo.${ext}`;
        fs.writeFileSync(path.join(dir, filename), file.buffer);

        const url = `/api/room-assets/${roomId}/${filename}?v=${Date.now()}`;
        // Update both game_rooms.logo_url and settings
        await GameRoomService.update(roomId, { logo_url: url });
        await GameRoomSettingsService.set(roomId, 'LOGO_URL', url);
        res.json({ success: true, url });
    } catch (error) {
        logError('API Error (POST upload/logo):', error);
        res.status(500).json({ error: 'Upload failed' });
    }
});

// Delete logo image
router.delete('/:roomId/admin/upload/logo', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const dir = path.join(process.cwd(), 'data', 'room-assets', roomId);
        if (fs.existsSync(dir)) {
            for (const f of fs.readdirSync(dir).filter(f => f.startsWith('logo.'))) {
                fs.unlinkSync(path.join(dir, f));
            }
        }
        await GameRoomService.update(roomId, { logo_url: null });
        await GameRoomSettingsService.delete(roomId, 'LOGO_URL');
        res.json({ success: true });
    } catch (error) {
        logError('API Error (DELETE upload/logo):', error);
        res.status(500).json({ error: 'Delete failed' });
    }
});

// Sprint 11 — Anonymous-identity merge admin endpoints (plan §15).
//
// Pending claim queue: active anonymous identities in this room, plus a rough
// Discord-match hint (server nickname ↔ user_mappings.iscored_username).
router.get('/:roomId/admin/identity/queue', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        const identities = await db.all(
            `SELECT ai.id, ai.server_nickname, ai.guild_id, ai.first_seen_at, ai.status
             FROM anonymous_identities ai
             WHERE ai.status = 'active' AND (ai.room_id = ? OR ai.room_id IS NULL)
             ORDER BY ai.first_seen_at DESC
             LIMIT 200`,
            roomId,
        );
        const results = await Promise.all(identities.map(async (ai: any) => {
            // Row counts across the 4 score tables for this nickname.
            const csRow = await db.get(
                `SELECT COUNT(*) AS c FROM community_scores
                 WHERE game_room_id = ? AND submitted_by_user_id IS NULL
                   AND merged_from_anonymous_identity_id IS NULL
                   AND LOWER(submitted_by_anonymous_name) = LOWER(?)`,
                roomId, ai.server_nickname,
            );
            // Potential target from user_mappings by nickname.
            const match = await db.get(
                `SELECT discord_user_id, iscored_username, avatar_hash FROM user_mappings
                 WHERE LOWER(iscored_username) = LOWER(?) LIMIT 1`,
                ai.server_nickname,
            );
            return {
                id: ai.id,
                serverNickname: ai.server_nickname,
                guildId: ai.guild_id,
                firstSeenAt: ai.first_seen_at,
                status: ai.status,
                anonymousScoreCount: csRow?.c ?? 0,
                potentialMatch: match ? {
                    discordUserId: match.discord_user_id,
                    username: match.iscored_username,
                    avatarHash: match.avatar_hash,
                } : null,
            };
        }));
        res.json(results);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/identity/queue):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/identity/audit', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
        const { MergeService } = await import('../../services/MergeService.js');
        const records = await MergeService.listMergeHistory(roomId, limit);
        // Enrich with the anonymous nickname + target username for display.
        const db = await getDatabase();
        const enriched = await Promise.all(records.map(async r => {
            const ai = await db.get(`SELECT server_nickname, status FROM anonymous_identities WHERE id = ?`, r.anonymousIdentityId);
            const targetMap = await db.get(`SELECT iscored_username FROM user_mappings WHERE discord_user_id = ?`, r.targetDiscordUserId);
            let summary = { moving: 0, frozen: 0 };
            try {
                const snap = JSON.parse(r.scoreIdsSnapshot) as { submissions?: string[]; community_scores?: number[]; score_history?: number[]; global_scores?: string[]; frozen_tournament_ids_at_merge?: string[] };
                summary.moving = (snap.submissions?.length ?? 0) + (snap.community_scores?.length ?? 0) + (snap.score_history?.length ?? 0) + (snap.global_scores?.length ?? 0);
                summary.frozen = snap.frozen_tournament_ids_at_merge?.length ?? 0;
            } catch { /* bad JSON — report zeros */ }
            return {
                ...r,
                anonymousNickname: ai?.server_nickname ?? null,
                anonymousStatus: ai?.status ?? null,
                targetUsername: targetMap?.iscored_username ?? null,
                summary,
            };
        }));
        res.json(enriched);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/identity/audit):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/identity/preview', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { anonymousIdentityId, targetUserId } = req.body || {};
        if (!Number.isInteger(anonymousIdentityId)) return res.status(400).json({ error: 'anonymousIdentityId (int) required' });
        if (!targetUserId || typeof targetUserId !== 'string') return res.status(400).json({ error: 'targetUserId required' });
        const { MergeService } = await import('../../services/MergeService.js');
        const preview = await MergeService.previewMerge(roomId, anonymousIdentityId, targetUserId);
        res.json(preview);
    } catch (error) {
        const msg = error instanceof Error ? error.message : 'preview failed';
        logError('API Error (POST rooms/:roomId/admin/identity/preview):', error);
        res.status(400).json({ error: msg });
    }
});

router.post('/:roomId/admin/identity/merge', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { anonymousIdentityId, targetUserId, reason, previewHash } = req.body || {};
        if (!Number.isInteger(anonymousIdentityId)) return res.status(400).json({ error: 'anonymousIdentityId (int) required' });
        if (!targetUserId || typeof targetUserId !== 'string') return res.status(400).json({ error: 'targetUserId required' });
        if (!previewHash || typeof previewHash !== 'string') return res.status(400).json({ error: 'previewHash required' });
        const adminId = req.user?.discordId || req.user?.localAdminId || 'unknown';

        const { MergeService } = await import('../../services/MergeService.js');
        try {
            const out = await MergeService.recordMerge({
                roomId,
                anonymousIdentityId,
                targetDiscordUserId: targetUserId,
                adminDiscordUserId: adminId,
                reason,
                previewHash,
            });
            const { RoomEventService } = await import('../../services/RoomEventService.js');
            RoomEventService.log(roomId, 'identity_merge', {
                mergeId: out.mergeId,
                anonymousIdentityId,
                targetUserId,
                movedRows: out.movedRows,
                reason: reason ?? null,
            }).catch(() => {});

            // Explicit audit write — auditMiddleware does NOT fire on router
            // routes. Identity operation.
            await AuditService.log({
                actor: adminId,
                action: 'identity.merge',
                target_type: 'player',
                target_id: targetUserId,
                details: JSON.stringify({
                    roomId, mergeId: out.mergeId, anonymousIdentityId, movedRows: out.movedRows, reason: reason ?? null,
                }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            res.status(201).json(out);
        } catch (err) {
            if (err instanceof Error && (err as Error & { code?: string }).code === 'MERGE_CONFLICT') {
                return res.status(409).json({ error: 'preview drift', fresh: (err as Error & { fresh?: unknown }).fresh });
            }
            throw err;
        }
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/identity/merge):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/:roomId/admin/identity/:mergeId/reverse', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const mergeId = Number(req.params.mergeId);
        if (!Number.isInteger(mergeId)) return res.status(400).json({ error: 'mergeId must be integer' });
        const adminId = req.user?.discordId || req.user?.localAdminId || 'unknown';
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;

        const { MergeService } = await import('../../services/MergeService.js');
        const out = await MergeService.reverseMerge({ mergeId, reversalAdminId: adminId, reason });
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        RoomEventService.log(roomId, 'identity_unmerge', {
            mergeId,
            returnedRows: out.returned,
            stayingRows: out.staying,
            reason: reason ?? null,
        }).catch(() => {});

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: adminId,
            action: 'identity.reverse',
            target_type: 'player',
            target_id: String(mergeId),
            details: JSON.stringify({ roomId, returnedRows: out.returned, stayingRows: out.staying, reason: reason ?? null }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        res.json(out);
    } catch (error) {
        const msg = error instanceof Error ? error.message : 'reverse failed';
        logError('API Error (POST rooms/:roomId/admin/identity/:mergeId/reverse):', error);
        res.status(400).json({ error: msg });
    }
});

router.get('/:roomId/admin/identity/:mergeId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const mergeId = Number(req.params.mergeId);
        if (!Number.isInteger(mergeId)) return res.status(400).json({ error: 'mergeId must be integer' });
        const { MergeService } = await import('../../services/MergeService.js');
        const record = await MergeService.getMergeRecord(mergeId);
        if (!record) return res.status(404).json({ error: 'merge record not found' });
        // If unreversed, include a fresh reversal preview to power the drill-down UI.
        let reversalPreview = null;
        if (!record.reversedAt) {
            try {
                reversalPreview = await MergeService.previewReversal(mergeId);
            } catch { /* best effort */ }
        }
        res.json({ record, reversalPreview });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/identity/:mergeId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Room activity log (G14, ADR 0037). Filters in the query string
// (player, from, to, tournament, game, category, type, q, problems, before,
// limit); dates are read in the room's timezone. A room admin sees only this
// room's rows, never raw ids, device ids, IPs or private detail keys.
router.get('/:roomId/admin/activity', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { ActivityLogService, parseActivityQuery } = await import('../../services/ActivityLogService.js');
        const { resolveTournamentTimezone } = await import('../../utils/roomTimezone.js');
        const roomId = req.params.roomId as string;
        const timezone = await resolveTournamentTimezone(null, roomId);
        const filters = { ...parseActivityQuery(req.query as Record<string, unknown>), roomId, timezone };
        const result = await ActivityLogService.query(filters, { superAdmin: req.user!.role === 'super_admin' });
        res.json({ ...result, timezone });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/activity):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/activity.csv', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const { ActivityLogService, parseActivityQuery } = await import('../../services/ActivityLogService.js');
        const { resolveTournamentTimezone } = await import('../../utils/roomTimezone.js');
        const roomId = req.params.roomId as string;
        const timezone = await resolveTournamentTimezone(null, roomId);
        const filters = { ...parseActivityQuery(req.query as Record<string, unknown>), roomId, timezone };
        const csv = await ActivityLogService.exportCsv(filters, { superAdmin: false });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="activity.csv"');
        res.send(csv);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/activity.csv):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// The Activity page's filter choices: this room's tournaments + its timezone.
router.get('/:roomId/admin/activity/meta', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        const { resolveTournamentTimezone } = await import('../../utils/roomTimezone.js');
        const tournaments = await db.all(
            `SELECT id, name FROM tournaments WHERE game_room_id = ? ORDER BY is_active DESC, name COLLATE NOCASE`, roomId,
        );
        res.json({ tournaments, timezone: await resolveTournamentTimezone(null, roomId) });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/activity/meta):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Platform usage check (are any tournaments using this platform in their platform_rules?)
router.get('/:roomId/admin/platform-usage/:platform', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const platform = req.params.platform as string;
        const db = await getDatabase();
        const rows = await db.all(
            `SELECT name FROM tournaments WHERE game_room_id = ? AND platform_rules LIKE ?`,
            [roomId, `%${platform}%`]
        );
        res.json({
            inUse: rows.length > 0,
            tournaments: rows.map((r: any) => r.name),
        });
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/platform-usage/:platform):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ==================== GAME STATE MANAGEMENT ====================

// List all games for a room (admin view with full state info)
/**
 * Rotation log (v2.146.0) — the room-admin-visible decision trail behind the
 * rotation: winner resolved, disposition applied, pick window granted, every
 * activation with its SOURCE and whose queue it consumed, placeholder
 * creations/removals, deactivations, deletions, cleanups and timeout pivots.
 *
 * Registered BEFORE `/:roomId/admin/game-states` is irrelevant (different
 * path), but it deliberately sits beside it: the panel lives on that page.
 */
router.get('/:roomId/admin/rotation-log', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const validationResult = validate(RotationLogQuerySchema, req.query);
        if ('error' in validationResult) return res.status(400).json({ error: validationResult.error });
        const { tournamentId, before, limit } = validationResult.data;

        const page = await RotationAuditService.list(roomId, { tournamentId, before, limit });
        res.json(page);
    } catch (error) {
        logError('API Error (GET rooms/:roomId/admin/rotation-log):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/game-states', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();
        const statusFilter = req.query.status ? (req.query.status as string).split(',') : null;

        // v2.4.0: LEFT JOIN tournaments so pinned games (tournament_id IS NULL)
        // appear. Scope by COALESCE(tournament.game_room_id, games.game_room_id)
        // since tournament-linked rows get their room via the tournament and
        // pinned rows carry it directly (migration 073).
        // picker_name (v2.133.2): the page used to render only `picker_type`
        // (blank for web picks) + the reminder count, so every queued row read
        // as an anonymous "(0r)". Same order as `resolveSubmitName`: this
        // room's claimed name → global display name → Discord username →
        // (v2.162.2) earliest iScored alias; the FE falls back to the raw id.
        let query = `
            SELECT g.id, g.name, g.status, g.iscored_id, g.picker_discord_id,
                   g.picker_type, g.picker_designated_at, g.reminder_count,
                   g.won_game_id, g.start_date, g.end_date,
                   g.queue_order, g.style_id,
                   g.queue_held_at, g.cooldown_override_granted_at,
                   COALESCE(t.cooldown_overrides_enabled, 0) as cooldown_overrides_enabled,
                   COALESCE(t.name, '(pinned)') as tournament_name,
                   COALESCE(t.type, '') as tournament_type,
                   t.id as tournament_id,
                   CASE WHEN g.tournament_id IS NULL THEN 1 ELSE 0 END as is_pinned,
                   COALESCE(rm.display_name, up.display_name, up.username,
                            (SELECT um.iscored_username FROM user_mappings um
                              WHERE um.discord_user_id = g.picker_discord_id
                              ORDER BY um.created_at ASC LIMIT 1),
                            CASE WHEN g.picker_discord_id = '${DELETED_USER_SENTINEL}' THEN '${DELETED_PLAYER_LABEL}' END) as picker_name
            FROM games g
            LEFT JOIN tournaments t ON g.tournament_id = t.id
            LEFT JOIN room_members rm ON rm.user_id = g.picker_discord_id AND rm.room_id = ?
            LEFT JOIN user_profiles up ON up.discord_user_id = g.picker_discord_id
            WHERE COALESCE(t.game_room_id, g.game_room_id) = ?
        `;
        const params: any[] = [roomId, roomId];

        if (statusFilter) {
            query += ` AND g.status IN (${statusFilter.map(() => '?').join(',')})`;
            params.push(...statusFilter);
        }

        query += `
            ORDER BY
              CASE g.status
                WHEN 'ACTIVE' THEN 1
                WHEN 'QUEUED' THEN 2
                WHEN 'COMPLETED' THEN 3
                WHEN 'ARCHIVED' THEN 4
              END,
              g.start_date DESC, g.queue_order ASC
        `;

        const games = await db.all(query, ...params);
        res.json(games);
    } catch (error) {
        logError('API Error (GET game-states):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Force change a game's status
router.patch('/:roomId/admin/game-states/:gameId/status', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const parsed = UpdateGameStateSchema.parse(req.body);
        const db = await getDatabase();

        // Verify game belongs to this room
        const game = await db.get(`
            SELECT g.*, t.game_room_id, t.type as tournament_type
            FROM games g JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND t.game_room_id = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        const oldStatus = game.status;
        const now = new Date().toISOString();

        // Update status with appropriate date fields
        if (parsed.status === 'ACTIVE') {
            await db.run('UPDATE games SET status = ?, start_date = COALESCE(start_date, ?), end_date = NULL WHERE id = ?', 'ACTIVE', now, gameId);
        } else if (parsed.status === 'COMPLETED') {
            await db.run('UPDATE games SET status = ?, end_date = ? WHERE id = ?', 'COMPLETED', now, gameId);
        } else if (parsed.status === 'QUEUED') {
            await db.run('UPDATE games SET status = ?, start_date = NULL, end_date = NULL WHERE id = ?', 'QUEUED', gameId);
        } else {
            await db.run('UPDATE games SET status = ? WHERE id = ?', parsed.status, gameId);
        }
        // Out of the queue: its place, its hold and any exception end with it.
        if (oldStatus === 'QUEUED' && parsed.status !== 'QUEUED') {
            await db.run(`UPDATE games SET ${QUEUE_LEAVE_SET_SQL} WHERE id = ?`, gameId);
        }

        // Sync to iScored if requested
        if (parsed.syncIScored && game.iscored_id) {
            const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
            const creds = await getIScoredCredsForRoom(roomId);
            const leaveOpen = parsed.status === 'COMPLETED' && !(await iscoredLocksOnComplete(roomId));
            if (creds && !leaveOpen) {
                try {
                    const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
                    await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                        if (parsed.status === 'ACTIVE') {
                            await client.setGameStatus(game.iscored_id, { locked: false, hidden: false });
                        } else if (parsed.status === 'COMPLETED') {
                            await client.setGameStatus(game.iscored_id, { locked: true });
                        } else if (parsed.status === 'ARCHIVED') {
                            // ARCHIVED is the local terminal state. When the
                            // admin opts in to syncIScored, ask iScored to soft-
                            // hide the entry (gentlest cleanup; doesn't delete).
                            await client.setGameStatus(game.iscored_id, { hidden: true });
                        }
                    });
                } catch (err) {
                    logError(`Failed to sync game ${gameId} to iScored:`, err);
                }
            }
        }

        // Invalidate leaderboard cache
        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);

        // A forced status change is a rotation decision when it puts a game on
        // or takes it off the board; that row mirrors into the activity log.
        // Other transitions (COMPLETED → ARCHIVED, → QUEUED) are bookkeeping,
        // stay out of the decision trail and get an activity row of their own.
        const syncedIScored = parsed.syncIScored && !!game.iscored_id;
        if (parsed.status === 'ACTIVE' && oldStatus !== 'ACTIVE') {
            await RotationAuditService.log({
                gameRoomId: roomId,
                tournamentId: game.tournament_id ?? null,
                tournamentName: null,
                eventType: 'game_activated',
                actor: adminActor(req),
                source: 'admin_manual',
                gameId,
                gameName: game.name,
                details: { route: 'force_status', previousStatus: oldStatus, syncedIScored },
            });
        } else if (parsed.status === 'COMPLETED' && oldStatus === 'ACTIVE') {
            await RotationAuditService.log({
                gameRoomId: roomId,
                tournamentId: game.tournament_id ?? null,
                tournamentName: null,
                eventType: 'game_deactivated',
                actor: adminActor(req),
                gameId,
                gameName: game.name,
                details: { trigger: 'admin', route: 'force_status', previousStatus: oldStatus, syncedIScored },
            });
        } else {
            const { RoomEventService } = await import('../../services/RoomEventService.js');
            await RoomEventService.log(roomId, 'game_state_change', {
                gameName: game.name, oldStatus, newStatus: parsed.status, syncedIScored,
            });
        }

        logInfo(`Admin forced game state: ${game.name} ${oldStatus} → ${parsed.status} (room: ${roomId})`);
        res.json({ success: true, oldStatus, newStatus: parsed.status });
    } catch (error: any) {
        if (error.name === 'ZodError') return res.status(400).json({ error: 'Invalid request', details: error.errors });
        logError('API Error (PATCH game-states/:gameId/status):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Clear picker assignment (cancel timeout)
router.patch('/:roomId/admin/game-states/:gameId/clear-picker', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const db = await getDatabase();

        const game = await db.get(`
            SELECT g.*, t.game_room_id
            FROM games g JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND t.game_room_id = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        await db.run(
            'UPDATE games SET picker_discord_id = NULL, picker_type = NULL, picker_designated_at = NULL, reminder_count = 0 WHERE id = ?',
            gameId
        );

        // The one activity row for this (it mirrors into the activity log, B50).
        await RotationAuditService.log({
            gameRoomId: roomId,
            tournamentId: game.tournament_id ?? null,
            tournamentName: null,
            eventType: 'pick_window_cleared',
            actor: adminActor(req),
            gameId,
            gameName: game.name,
            details: {
                picker: game.picker_discord_id ?? null,
                pickerType: game.picker_type ?? null,
                designatedAt: game.picker_designated_at ?? null,
                remindersSent: game.reminder_count ?? 0,
            },
        });

        logInfo(`Admin cleared picker for game: ${game.name} (room: ${roomId})`);
        res.json({ success: true });
    } catch (error) {
        logError('API Error (PATCH game-states/:gameId/clear-picker):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Delete a game row (cleanup phantom/orphaned entries)
router.delete('/:roomId/admin/game-states/:gameId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const parsed = DeleteGameStateSchema.parse(req.body);
        const db = await getDatabase();

        // v2.4.0: LEFT JOIN tournaments + COALESCE on game_room_id so pinned
        // games (tournament_id IS NULL) resolve via the denormalized
        // games.game_room_id column added in migration 073. Tournament games
        // keep working because their row inherits the same FK.
        const game = await db.get(`
            SELECT g.*, t.game_room_id AS tournament_game_room_id
            FROM games g LEFT JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND COALESCE(t.game_room_id, g.game_room_id) = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        // Safety guard: never silently delete a LIVE game. Deleting an ACTIVE
        // game mid-round removes it and orphans its scores, so require an explicit
        // force flag (the UI shows a warning before setting it). For a normal
        // end-of-round, admins Deactivate on the Tournaments page instead. This
        // also protects non-UI callers (API/scripts) that omit force.
        if (game.status === 'ACTIVE' && !parsed.force) {
            return res.status(409).json({
                error: `"${game.name}" is currently ACTIVE. Deactivate it for a normal end-of-round, or confirm force-delete to remove it mid-round.`,
                status: 'ACTIVE',
                gameName: game.name,
            });
        }

        // Delete from iScored if requested (per-room creds via resolver).
        // This route's PURPOSE is the local row removal (phantom/orphan cleanup);
        // the iScored delete is an opt-in side effect. So when the per-room
        // kill-switch refuses deletes we skip only that side effect and still do
        // the local work, reporting `iscoredStatus: 'skipped'` — a 409 here would
        // leave the admin unable to clean up their own local row.
        const deletesAllowed = await iscoredDeletesAllowed(roomId);
        let iscoredStatus: 'deleted' | 'failed' | 'shared' | 'skipped' | 'not-requested' = 'not-requested';
        if (parsed.deleteFromIScored && game.iscored_id && !deletesAllowed) {
            iscoredStatus = 'skipped';
            logWarn(`iScored deletes disabled for room ${roomId} — "${game.name}" (${game.iscored_id}) left on iScored; removing local row only.`);
        } else if (parsed.deleteFromIScored && await iscoredEntryInUse(game.iscored_id, gameId)) {
            iscoredStatus = 'shared';
            logInfo(`"${game.name}" (${game.iscored_id}) left on iScored, another live or queued game uses it; removing local row only.`);
        } else if (parsed.deleteFromIScored && game.iscored_id) {
            const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
            const creds = await getIScoredCredsForRoom(roomId);
            if (creds) {
                try {
                    const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
                    const deleted = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                        // Rollback safety net (v2.117.0) — snapshot before the delete.
                        const { IScoredSnapshotService } = await import('../../services/IScoredSnapshotService.js');
                        await IScoredSnapshotService.captureBeforeMutation(client, creds, 'admin-delete', [roomId]);
                        return await client.deleteGame(game.iscored_id, game.name);
                    });
                    if (deleted) {
                        logInfo(`Deleted game from iScored: ${game.name} (${game.iscored_id})`);
                        iscoredStatus = 'deleted';
                    } else {
                        logWarn(`iScored delete skipped for ${game.name} (${game.iscored_id}): not in dropdown.`);
                        iscoredStatus = 'failed';
                    }
                } catch (err) {
                    logError(`Failed to delete game ${gameId} from iScored:`, err);
                    iscoredStatus = 'failed';
                }
            }
        }

        // v2.4.0: unlink scores instead of cascading, so player history is
        // preserved even when the game row is removed (matches unpin semantics).
        await db.run('UPDATE submissions SET game_id = NULL WHERE game_id = ?', gameId);
        await db.run('DELETE FROM leaderboard_cache WHERE game_id = ?', gameId);
        await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', gameId);
        await db.run('UPDATE global_scores SET origin_game_id = NULL WHERE origin_game_id = ?', gameId);
        await db.run('DELETE FROM games WHERE id = ?', gameId);

        // The one activity row for this (it mirrors into the activity log).
        // A `[Pending Pick]` row deleted here is the admin cancelling a
        // reserved slot ("Clean Phantoms"), which the trail records as a
        // placeholder removal rather than a game deletion.
        await RotationAuditService.log({
            gameRoomId: roomId,
            tournamentId: game.tournament_id ?? null,
            tournamentName: null,
            eventType: game.name === '[Pending Pick]' ? 'placeholder_deleted' : 'game_deleted',
            actor: adminActor(req),
            gameId,
            gameName: game.name,
            details: game.name === '[Pending Pick]'
                ? { reason: 'admin_removed', picker: game.picker_discord_id ?? null, previousStatus: game.status }
                : { route: 'game_states_delete', previousStatus: game.status, iscoredStatus, force: !!parsed.force },
        });

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'game.delete',
            target_type: 'game',
            target_id: gameId,
            details: JSON.stringify({
                roomId, gameName: game.name, status: game.status,
                deletedFromIScored: parsed.deleteFromIScored && !!game.iscored_id && deletesAllowed,
                iscoredStatus, force: !!parsed.force,
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        logInfo(`Admin deleted game: ${game.name} (status: ${game.status}, room: ${roomId})`);
        res.json({
            success: true,
            iscoredStatus,
            ...(iscoredStatus === 'skipped' ? { message: ISCORED_DELETES_DISABLED_MESSAGE } : {}),
            ...(iscoredStatus === 'shared' ? { message: ISCORED_ENTRY_IN_USE_MESSAGE } : {}),
        });
    } catch (error: any) {
        if (error.name === 'ZodError') return res.status(400).json({ error: 'Invalid request', details: error.errors });
        logError('API Error (DELETE game-states/:gameId):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const NOT_NAME_ONLY = 'This room has no scores to remove under that name, or one of its games still uses it.';

// B22 — what "Also delete every score" / "Remove this table" would delete, exactly.
router.get('/:roomId/admin/games/:gameId/score-removal', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const preview = await TableScoreRemovalService.preview(req.params.roomId as string, { gameId: req.params.gameId as string });
        if (!preview) return res.status(404).json({ error: 'Game not found in this room' });
        res.json(preview);
    } catch (error) {
        logError('API Error (GET admin/games/:gameId/score-removal):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.get('/:roomId/admin/name-only-table', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const name = typeof req.query.name === 'string' ? req.query.name : '';
        const preview = await TableScoreRemovalService.preview(req.params.roomId as string, { name });
        if (!preview) return res.status(404).json({ error: NOT_NAME_ONLY });
        res.json(preview);
    } catch (error) {
        logError('API Error (GET admin/name-only-table):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/** The one activity row and one audit row of a removal that did not finish. */
async function recordStoppedRemoval(req: Request, target: RemovalTarget, gameName: string | null, deleted: number, total: number): Promise<void> {
    const roomId = req.params.roomId as string;
    await ActivityLogService.record({
        roomId, category: 'admin', eventType: 'table_scores_delete_stopped', severity: 'problem', gameName,
        summary: `Removing ${gameName ?? 'a table'} stopped part way: ${deleted} of ${total} scores deleted`,
        details: { scoresDeleted: deleted, scoresTotal: total },
    });
    await AuditService.log({
        actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
        action: 'table.scores_delete', target_type: 'game', target_id: target.gameId ?? target.name ?? '',
        details: JSON.stringify({ roomId, gameName, stopped: true, scoresDeleted: deleted, scoresTotal: total }),
        ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
        correlation_id: req.correlationId || '',
    });
}

/** Past this the caller is told it is still running (Cloudflare gives up on a request after 100 s). */
const REMOVAL_ANSWER_MS = 45_000;

/**
 * B22 — delete a table's scores for a route, answering 202 when it takes long
 * (the work carries on; check `res.headersSent` afterwards). A refusal or a
 * stop is answered here and returns null. A stop writes its audit and activity
 * row; a finished removal's are the caller's.
 */
async function removeTableScores(
    req: Request, res: Response, target: RemovalTarget,
): Promise<RemovalPreview | null> {
    const roomId = req.params.roomId as string;
    const actor = req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin';
    const timer = setTimeout(() => {
        ActivityLogService.suppressAdminRow();
        if (!res.headersSent) res.status(202).json({ stillRunning: true });
    }, REMOVAL_ANSWER_MS);
    try {
        return await TableScoreRemovalService.remove(roomId, target, typeof req.query.check === 'string' ? req.query.check : '', actor);
    } catch (err) {
        if (err instanceof RemovalRefusedError) {
            res.status(err.status).json({ error: err.message });
            return null;
        }
        if (!(err instanceof RemovalStoppedError)) throw err;
        const gameName = target.name ?? (await (await getDatabase()).get('SELECT name FROM games WHERE id = ?', target.gameId))?.name ?? null;
        await recordStoppedRemoval(req, target, gameName, err.deleted, err.total);
        if (!res.headersSent) res.status(500).json({ error: err.message });
        return null;
    } finally {
        clearTimeout(timer);
    }
}

// B22 — delete every score of a table whose game is already gone from the room.
router.delete('/:roomId/admin/name-only-table', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const name = typeof req.query.name === 'string' ? req.query.name : '';
        const removed = await removeTableScores(req, res, { name });
        if (!removed) return;
        const { check: _check, ...counts } = removed;
        await ActivityLogService.record({
            roomId, category: 'admin', eventType: 'table_scores_deleted', gameName: removed.gameName,
            summary: `Every score on ${removed.gameName} deleted: ${removalCountsText(removed)}`,
            details: { ...counts },
        });
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'table.scores_delete',
            target_type: 'game',
            target_id: removed.gameName,
            details: JSON.stringify({ roomId, ...counts }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        if (!res.headersSent) res.json({ success: true, removed: counts });
    } catch (error) {
        logError('API Error (DELETE admin/name-only-table):', error);
        if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Remove a game from leaderboard. Scores/history are retained for player
// records unless `?scores=delete` (B22), which deletes the game's own first.
router.delete('/:roomId/admin/games/:gameId', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    let removed: RemovalPreview | null = null;
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const db = await getDatabase();

        const game = await db.get(`
            SELECT g.*, t.game_room_id
            FROM games g JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND t.game_room_id = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        // Before iScored and the games row, so a stop part way leaves the game to try again on.
        if (req.query.scores === 'delete') {
            removed = await removeTableScores(req, res, { gameId });
            if (!removed) return;
        }

        // Clean up on iScored if the game has an iScored ID.
        // Like the sibling game-states delete, this route's PURPOSE is the local
        // removal (scores are deliberately retained) — the iScored delete is a
        // side effect. The per-room kill-switch therefore skips only that side
        // effect, reported as `iscoredStatus: 'skipped'`; the local removal that
        // the admin actually asked for still happens.
        const deletesAllowed = await iscoredDeletesAllowed(roomId);
        let iscoredStatus: 'deleted' | 'failed' | 'shared' | 'skipped' | 'not-requested' = 'not-requested';
        if (game.iscored_id && !deletesAllowed) {
            iscoredStatus = 'skipped';
            logWarn(`iScored deletes disabled for room ${roomId} — "${game.name}" (${game.iscored_id}) left on iScored; removing local game row only.`);
        } else if (await iscoredEntryInUse(game.iscored_id, gameId)) {
            iscoredStatus = 'shared';
            logInfo(`"${game.name}" (${game.iscored_id}) left on iScored, another live or queued game uses it; removing local game row only.`);
        } else if (game.iscored_id) {
            const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
            const creds = await getIScoredCredsForRoom(roomId);
            if (creds) {
                try {
                    const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
                    const deleted = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                        // Rollback safety net (v2.117.0) — snapshot before the delete.
                        const { IScoredSnapshotService } = await import('../../services/IScoredSnapshotService.js');
                        await IScoredSnapshotService.captureBeforeMutation(client, creds, 'admin-delete', [roomId]);
                        return await client.deleteGame(game.iscored_id, game.name);
                    });
                    if (deleted) {
                        logInfo(`Deleted game from iScored: ${game.name} (${game.iscored_id})`);
                        iscoredStatus = 'deleted';
                    } else {
                        logWarn(`iScored delete skipped for ${game.name} (${game.iscored_id}): not in dropdown.`);
                        iscoredStatus = 'failed';
                    }
                } catch (err) {
                    logError(`Failed to delete game ${gameId} from iScored:`, err);
                    iscoredStatus = 'failed';
                    // Continue with local deletion even if iScored fails
                }
            }
        }

        // Retain submissions & score_history for player records, but unlink them
        // from the game first (FK enforcement, S3) so the games delete doesn't
        // violate the game_id FK. Mirrors the sibling game-states delete above.
        await db.run('DELETE FROM leaderboard_cache WHERE game_id = ?', gameId);
        await db.run('UPDATE submissions SET game_id = NULL WHERE game_id = ?', gameId);
        await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', gameId);
        await db.run('UPDATE global_scores SET origin_game_id = NULL WHERE origin_game_id = ?', gameId);
        await db.run('DELETE FROM scores WHERE game_id = ?', gameId);
        await db.run('DELETE FROM games WHERE id = ?', gameId);

        const { LeaderboardService } = await import('../../services/LeaderboardService.js');
        await LeaderboardService.invalidate(gameId);

        // The one activity row for this (it mirrors into the activity log).
        await RotationAuditService.log({
            gameRoomId: roomId,
            tournamentId: game.tournament_id ?? null,
            tournamentName: null,
            eventType: 'game_deleted',
            actor: adminActor(req),
            gameId,
            gameName: game.name,
            details: {
                route: 'remove_from_leaderboard',
                previousStatus: game.status,
                iscoredStatus,
                scoresRetained: !removed,
                ...(removed ? { scoresDeleted: removalCountsText(removed) } : {}),
            },
        });

        // Explicit audit write — auditMiddleware does NOT fire on router routes.
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'game.remove',
            target_type: 'game',
            target_id: gameId,
            details: JSON.stringify({
                roomId, gameName: game.name, status: game.status, scoresRetained: !removed,
                ...(removed ? { scores: removed.scores, players: removed.players, photos: removed.photos, globalCopies: removed.globalCopies, kept: removed.kept } : {}),
            }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });

        logInfo(`Admin removed game from leaderboard: ${game.name} (status: ${game.status}, room: ${roomId}, scores ${removed ? 'deleted' : 'retained'})`);
        if (!res.headersSent) res.json({
            success: true,
            iscoredStatus,
            ...(iscoredStatus === 'skipped' ? { message: ISCORED_DELETES_DISABLED_MESSAGE } : {}),
            ...(iscoredStatus === 'shared' ? { message: ISCORED_ENTRY_IN_USE_MESSAGE } : {}),
        });
    } catch (error: any) {
        logError('API Error (DELETE admin/games/:gameId):', error);
        if (removed) await recordStoppedRemoval(req, { gameId: req.params.gameId as string }, removed.gameName, removed.scores, removed.scores);
        if (!res.headersSent) {
            res.status(500).json({ error: removed ? 'The scores were deleted, but the game could not be removed. Try again.' : 'Internal Server Error' });
        }
    }
});

/** Tag a pinned (non-tournament) row gets on iScored — mirrors the pin route's default. */
const PIN_DEFAULT_ISCORED_TAG = 'MG';

/**
 * The Arcaid-side per-player bests for one game, ready to replay onto a fresh
 * iScored entry. `submissions` is the source of truth for best-per-player-per-
 * game; `score_history` is the fallback for a game whose submissions rows were
 * unlinked (`game_id = NULL`) or never written. iScored keeps one best per
 * player and rejects anything lower, so only bests are worth pushing.
 */
async function arcaidBestsForGame(gameId: string): Promise<Array<{ name: string; score: number }>> {
    const db = await getDatabase();
    const clean = (rows: Array<{ name: string | null; score: number | null }>) =>
        rows
            .map(r => ({ name: String(r.name ?? '').trim(), score: Number(r.score ?? 0) }))
            .filter(r => r.name.length > 0 && Number.isFinite(r.score));

    const fromSubmissions = await db.all<{ name: string | null; score: number | null }[]>(
        `SELECT iscored_username AS name, MAX(score) AS score
         FROM submissions
         WHERE game_id = ? AND iscored_username IS NOT NULL AND TRIM(iscored_username) <> ''
         GROUP BY LOWER(iscored_username)`,
        gameId,
    );
    const bests = clean(fromSubmissions || []);
    if (bests.length > 0) return bests;

    const fromHistory = await db.all<{ name: string | null; score: number | null }[]>(
        `SELECT iscored_username AS name, MAX(score) AS score
         FROM score_history
         WHERE game_id = ? AND iscored_username IS NOT NULL AND TRIM(iscored_username) <> ''
         GROUP BY LOWER(iscored_username)`,
        gameId,
    );
    return clean(fromHistory || []);
}

// Sync a single game to iScored (granular operations)
router.post('/:roomId/admin/game-states/:gameId/sync-iscored', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameId = req.params.gameId as string;
        const parsed = SyncIScoredActionSchema.parse(req.body);
        const db = await getDatabase();

        // LEFT JOIN + COALESCE (matching the game-states LIST route) so PINNED
        // rows — tournament_id IS NULL, room carried on games.game_room_id — are
        // reachable too. The old INNER JOIN 404'd them, which meant the one row
        // type the repair action most needs to reach could not be reached.
        const game = await db.get(`
            SELECT g.*, t.type AS tournament_type
            FROM games g
            LEFT JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.id = ? AND COALESCE(t.game_room_id, g.game_room_id) = ?
        `, gameId, roomId);
        if (!game) return res.status(404).json({ error: 'Game not found in this room' });

        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(roomId);
        if (!creds) {
            return res.status(400).json({ error: 'No iScored credentials configured for this room.' });
        }
        // Hoist the iscored_id requirement check out of the withSession
        // callback — throwing inside the registry callback would propagate as a
        // generic 500, so do the validation up here and return 400 cleanly.
        const requiresIscoredId =
            parsed.action === 'lock' || parsed.action === 'unlock'
            || parsed.action === 'hide' || parsed.action === 'unhide'
            || parsed.action === 'delete';
        if (requiresIscoredId && !game.iscored_id) {
            return res.status(400).json({ error: 'Game has no iScored ID' });
        }
        // Per-room delete kill-switch. Unlike the two game-removal routes, the
        // ENTIRE purpose of this action is the remote delete — there is no local
        // work to fall back to — so refuse outright, before any session is
        // acquired. Every other action (lock/unlock/hide/unhide/create) is
        // reversible or additive and stays allowed.
        if (parsed.action === 'delete' && !(await iscoredDeletesAllowed(roomId))) {
            return res.status(409).json({ error: ISCORED_DELETES_DISABLED_MESSAGE });
        }
        if (parsed.action === 'delete' && await iscoredEntryInUse(game.iscored_id, gameId)) {
            return res.status(409).json({ error: ISCORED_ENTRY_IN_USE_MESSAGE });
        }

        // ── 'recreate' — repair a game whose iScored entry vanished (v2.123.2).
        //
        // The rtx_pinball incident (2026-08-21): an admin deleted a DUPLICATE on
        // iScored and took out the entry Arcaid was linked to. The local row
        // stayed ACTIVE with a dead `iscored_id`, so every score push answered
        // "Access Denied" and the page offered no way back — "Create on iScored"
        // only rendered when the id was already NULL.
        //
        // This action creates a fresh entry, re-links `games.iscored_id`, and
        // replays the Arcaid-side per-player bests onto it. It DELETES nothing,
        // so the per-room delete kill-switch does not apply. Everything runs in
        // ONE session so a cron fire can't interleave a dropdown-state flip.
        if (parsed.action === 'recreate') {
            const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
            const { createIScoredGame } = await import('../../engine/iscoredGameCreate.js');
            const oldId: string | null = game.iscored_id ?? null;

            type RecreateOutcome =
                | { conflict: true }
                | { conflict: false; newId: string; submitted: number; rejected: number };

            const outcome = await IScoredSessionRegistry.getInstance().withSession(creds, async (client): Promise<RecreateOutcome> => {
                const { IScoredSnapshotService, resolveScoreSubmitter, replayScoresToIScored } =
                    await import('../../services/IScoredSnapshotService.js');
                // Rollback net FIRST. This path creates rather than deletes, but
                // it rewrites `games.iscored_id` and replays scores — a snapshot
                // is what makes the board state before the repair recoverable.
                await IScoredSnapshotService.captureBeforeMutation(client, creds, 'recreate', [roomId]);

                // Never create a duplicate. If the id Arcaid holds is still on
                // the board, the link is fine and there is nothing to repair.
                // A NULL id needs no check — that is just a create.
                if (oldId) {
                    const onBoard = await client.getGamesOnIScored();
                    if (onBoard.some((g: { id: string }) => String(g.id) === String(oldId))) {
                        return { conflict: true };
                    }
                }

                // Canonical 3-call create shape (same as activation and pin).
                // Pinned rows carry no tournament type — they take the pin default tag.
                const tag: string | null = game.tournament_id ? (game.tournament_type || null) : PIN_DEFAULT_ISCORED_TAG;
                // A repair always gets a fresh entry; a first create (no id yet)
                // may pick up the one a failed create left behind.
                const newId = await createIScoredGame(client, {
                    roomId, name: game.name, styleId: game.style_id || undefined, tag, gameId, alwaysNew: !!oldId,
                });
                if (tag) {
                    try {
                        await client.setGameTags(newId, tag);
                    } catch (tagErr) {
                        logWarn(`iScored recreate: tag "${tag}" failed for "${game.name}" — continuing`, tagErr);
                    }
                }
                // Scores go in while the game is OPEN: iScored rejects submissions
                // to a locked game (same open-first shape as pin + snapshot restore).
                await client.setGameStatus(newId, { locked: false, hidden: false });
                await db.run('UPDATE games SET iscored_id = ? WHERE id = ?', newId, gameId);

                const bests = await arcaidBestsForGame(gameId);
                const sink = await resolveScoreSubmitter(client, creds);
                const replay = await replayScoresToIScored(sink, newId, bests, `iScored recreate / "${game.name}"`);
                return { conflict: false, newId, submitted: replay.submitted, rejected: replay.rejected };
            });

            if (outcome.conflict) {
                return res.status(409).json({
                    error: `This game still exists on iScored (id ${oldId}) — nothing to repair.`,
                    iscoredId: oldId,
                });
            }

            // Same fire-and-forget lineup reorder the activate route does.
            const { TournamentEngine } = await import('../../engine/TournamentEngine.js');
            trackBackground(TournamentEngine.getInstance().reorderIScoredLineup(roomId).catch(() => {}));

            const { LeaderboardService } = await import('../../services/LeaderboardService.js');
            await LeaderboardService.invalidate(gameId);

            const { RoomEventService } = await import('../../services/RoomEventService.js');
            await RoomEventService.log(roomId, 'iscored_sync', {
                gameName: game.name, action: 'recreate', oldId, newId: outcome.newId,
            });

            await AuditService.log({
                actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
                action: 'game_state.iscored_recreate',
                target_type: 'game',
                target_id: gameId,
                details: JSON.stringify({
                    roomId, gameName: game.name,
                    oldId, newId: outcome.newId,
                    submitted: outcome.submitted, rejected: outcome.rejected,
                }),
                ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
                correlation_id: req.correlationId || '',
            });

            logInfo(`Admin iScored recreate: "${game.name}" ${oldId ?? '(none)'} → ${outcome.newId} (${outcome.submitted} score(s) replayed, ${outcome.rejected} rejected, room ${roomId})`);
            return res.json({
                success: true,
                action: 'recreate',
                newId: outcome.newId,
                oldId,
                scoresSubmitted: outcome.submitted,
                scoresRejected: outcome.rejected,
            });
        }

        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
        const { createIScoredGame } = await import('../../engine/iscoredGameCreate.js');
        await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
            switch (parsed.action) {
                case 'lock':
                    await client.setGameStatus(game.iscored_id, { locked: true });
                    break;
                case 'unlock':
                    await client.setGameStatus(game.iscored_id, { locked: false, hidden: false });
                    break;
                case 'hide':
                    await client.setGameStatus(game.iscored_id, { hidden: true });
                    break;
                case 'unhide':
                    await client.setGameStatus(game.iscored_id, { hidden: false });
                    break;
                case 'delete': {
                    const deleted = await client.deleteGame(game.iscored_id, game.name);
                    if (!deleted) {
                        logWarn(`iScored delete skipped for ${game.name} (${game.iscored_id}): not in dropdown.`);
                    }
                    await db.run('UPDATE games SET iscored_id = NULL WHERE id = ?', gameId);
                    break;
                }
                case 'create': {
                    const styleId = game.style_id || undefined;
                    const newId = await createIScoredGame(client, {
                        roomId, name: game.name, styleId, tag: game.tournament_type, gameId,
                    });
                    await db.run('UPDATE games SET iscored_id = ? WHERE id = ?', newId, gameId);
                    break;
                }
            }
        });

        const { RoomEventService } = await import('../../services/RoomEventService.js');
        await RoomEventService.log(roomId, 'iscored_sync', { gameName: game.name, action: parsed.action });

        logInfo(`Admin iScored sync: ${parsed.action} on ${game.name} (room: ${roomId})`);
        res.json({ success: true, action: parsed.action });
    } catch (error: any) {
        if (error.name === 'ZodError') return res.status(400).json({ error: 'Invalid request', details: error.errors });
        logError('API Error (POST game-states/:gameId/sync-iscored):', error);
        res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
});

// Force maintenance for a tournament
router.post('/:roomId/admin/game-states/force-maintenance', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { tournamentId } = req.body;
        if (!tournamentId) return res.status(400).json({ error: 'tournamentId required' });

        const db = await getDatabase();
        const tournament = await db.get('SELECT id, name, game_room_id FROM tournaments WHERE id = ? AND game_room_id = ?', tournamentId, roomId);
        if (!tournament) return res.status(404).json({ error: 'Tournament not found in this room' });

        const { RoomEventService } = await import('../../services/RoomEventService.js');
        await RoomEventService.log(roomId, 'force_maintenance', { tournamentName: tournament.name });

        logInfo(`Admin forcing maintenance for tournament: ${tournament.name} (room: ${roomId})`);

        // Await the run so the admin sees the REAL outcome (S10) instead of an
        // optimistic "triggered" + a blind FE refetch. The per-tournament mutex
        // bounds the runtime; a forced run is an explicit admin action, so
        // blocking the response is acceptable.
        try {
            await TournamentEngine.getInstance().runMaintenance(tournamentId);
        } catch (err) {
            logError(`Forced maintenance failed for ${tournament.name}:`, err);
            return res.status(500).json({
                error: err instanceof Error ? err.message : 'Maintenance failed',
                tournamentName: tournament.name,
            });
        }

        // Report the outcome the run just recorded to the maintenance-run trail.
        const { MaintenanceRunService } = await import('../../services/MaintenanceRunService.js');
        const latest = (await MaintenanceRunService.getLatestPerTournament(roomId)).get(tournamentId);
        res.json({
            success: true,
            outcome: latest?.outcome ?? 'success',
            summary: latest?.summary ?? `Maintenance complete for ${tournament.name}`,
            message: `Maintenance complete for ${tournament.name}`,
        });
    } catch (error) {
        logError('API Error (POST game-states/force-maintenance):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET — room-admin health / observability surface (S10). Real Discord gateway
// readiness + guild membership (not env-var presence), ScoreSyncPoller sync
// status, per-tournament last-run outcome + next fire, and app version.
router.get('/:roomId/admin/health', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const db = await getDatabase();

        // --- Discord gateway health (real readiness, not env presence) ---
        const { getDiscordClient } = await import('../../discord/DiscordClient.js');
        const discordClient = getDiscordClient();
        const guildId = await GameRoomSettingsService.get(roomId, 'DISCORD_GUILD_ID');
        const discordEnabled = (await GameRoomSettingsService.get(roomId, 'DISCORD_ENABLED')) !== 'false';
        const ready = !!discordClient?.isReady();
        const inGuild = ready && guildId ? discordClient!.isInGuild(guildId) : null;

        // --- Poller sync status (global singleton) — scoped to THIS room's
        // account only (D3, v2.32.0). Pre-fix this leaked every OTHER room's
        // iScored account health onto this room's dashboard, since the poller
        // tracks accounts globally. `getIScoredCredsForRoom` already applies
        // the room's ISCORED_ENABLED gate + per-room/env creds resolution;
        // accountHealth (surfaced as PollerAccountStatus.name) is keyed by
        // `creds.gameroomName` (see ScoreSyncPoller.recordAccountSuccess/Failure),
        // so filtering on that name isolates this room's own account. No creds
        // → no accounts (room isn't polled at all).
        const { ScoreSyncPoller } = await import('../../engine/ScoreSyncPoller.js');
        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const rawPoller = ScoreSyncPoller.getInstance().getStatus();
        const iscoredEnabled = (await GameRoomSettingsService.get(roomId, 'ISCORED_ENABLED')) !== 'false';
        const roomIScoredCreds = await getIScoredCredsForRoom(roomId);
        const poller = {
            ...rawPoller,
            accounts: roomIScoredCreds
                ? rawPoller.accounts.filter(a => a.name === roomIScoredCreds.gameroomName)
                : [],
        };

        // --- Per-tournament maintenance trail + next fire ---
        const { MaintenanceRunService } = await import('../../services/MaintenanceRunService.js');
        const { getNextRunTime } = await import('../../utils/cronUtils.js');
        const latestRuns = await MaintenanceRunService.getLatestPerTournament(roomId);
        const healthRoomTz = await roomTimezone(roomId);
        const tournamentRows = await db.all(
            'SELECT id, name, is_active, cadence FROM tournaments WHERE game_room_id = ? ORDER BY display_order ASC, name ASC',
            roomId,
        );
        const maintenance = tournamentRows.map((t: any) => {
            let nextFireAt: string | null = null;
            // Only compute a next fire for active tournaments — a paused one has
            // its maintenance cron removed by Scheduler.reload().
            if (t.is_active !== 0 && t.cadence) {
                try {
                    const c = JSON.parse(t.cadence);
                    if (c.cron) {
                        const next = getNextRunTime(c.cron, resolveTimezone(c.timezone, healthRoomTz));
                        nextFireAt = next ? next.toISOString() : null;
                    }
                } catch { /* leave null on malformed cadence */ }
            }
            return {
                tournamentId: t.id,
                tournamentName: t.name,
                isActive: t.is_active !== 0,
                lastRun: latestRuns.get(t.id) ?? null,
                nextFireAt,
            };
        });

        const { getVersionInfo } = await import('../../utils/version.js');

        res.json({
            discord: { enabled: discordEnabled, ready, inGuild, guildId: guildId || null },
            iscored: { enabled: iscoredEnabled, configured: !!roomIScoredCreds },
            poller,
            maintenance,
            version: getVersionInfo(),
        });
    } catch (error) {
        logError('API Error (GET admin/health):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET — iScored LINK CHECK (v2.123.2). The mirror image of reconcile: reconcile
// asks "what is on iScored that Arcaid no longer tracks?", this asks "which of
// Arcaid's links point at an entry that is GONE?". A missing entry is invisible
// until a score push fails with "Access Denied", so give the admin a button that
// names the broken rows before a player hits one. Read-only — one
// getGamesOnIScored() inside one session, exactly like the reconcile GET.
router.get('/:roomId/admin/game-states/iscored-link-check', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(roomId);
        if (!creds) return res.status(400).json({ error: 'No iScored credentials configured for this room.' });

        const db = await getDatabase();
        // ACTIVE + COMPLETED only: ARCHIVED rows are post-cleanup anchors whose
        // iScored entry is SUPPOSED to be gone, and QUEUED rows never had one.
        const rows = await db.all<{ id: string; name: string; iscored_id: string; status: string }[]>(`
            SELECT g.id, g.name, g.iscored_id, g.status
            FROM games g
            LEFT JOIN tournaments t ON g.tournament_id = t.id
            WHERE COALESCE(t.game_room_id, g.game_room_id) = ?
              AND g.iscored_id IS NOT NULL
              AND g.status IN ('ACTIVE', 'COMPLETED')
            ORDER BY CASE g.status WHEN 'ACTIVE' THEN 1 ELSE 2 END, g.start_date DESC
        `, roomId);

        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
        const iscoredGames = await IScoredSessionRegistry.getInstance()
            .withSession(creds, (client) => client.getGamesOnIScored());
        const present = new Set(iscoredGames.map((g: { id: string }) => String(g.id)));

        const games = rows.map(r => ({
            gameId: r.id,
            name: r.name,
            iscoredId: r.iscored_id,
            status: r.status,
            present: present.has(String(r.iscored_id)),
        }));
        res.json({ games, missingCount: games.filter(g => !g.present).length });
    } catch (error: any) {
        logError('API Error (GET game-states/iscored-link-check):', error);
        res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
});

// GET — iScored reconcile DRY-RUN. Categorize the games currently on iScored
// (by iscored_id) against the local DB into keep / orphans / unmanaged so an
// admin can clean up entries Arcaid archived but iScored never deleted.
router.get('/:roomId/admin/game-states/iscored-reconcile', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(roomId);
        if (!creds) return res.status(400).json({ error: 'No iScored credentials configured for this room.' });

        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
        const iscoredGames = await IScoredSessionRegistry.getInstance()
            .withSession(creds, (client) => client.getGamesOnIScored());

        const { buildReconcilePlan } = await import('../../services/IScoredReconcileService.js');
        const plan = await buildReconcilePlan(iscoredGames);
        res.json(plan);
    } catch (error: any) {
        logError('API Error (GET game-states/iscored-reconcile):', error);
        res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
});

// POST — EXECUTE reconcile: delete the given iScored gameIDs. The plan is
// re-derived inside the session and anything in `keep` is refused, so a live
// game can never be deleted even if the client sends a stale or forged id.
router.post('/:roomId/admin/game-states/iscored-reconcile', requireAuth, requireRoomAccess('roomId'), async (req, res) => {
    try {
        const roomId = req.params.roomId as string;
        const gameIds: string[] = Array.isArray(req.body?.gameIds)
            ? req.body.gameIds.map((g: unknown) => String(g))
            : [];
        if (gameIds.length === 0) return res.status(400).json({ error: 'No gameIds provided.' });

        // Per-room delete kill-switch. Reconcile exists ONLY to delete iScored
        // entities, so refuse before acquiring a session. The dry-run GET above
        // is read-only and stays available.
        if (!(await iscoredDeletesAllowed(roomId))) {
            return res.status(409).json({ error: ISCORED_DELETES_DISABLED_MESSAGE });
        }

        const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(roomId);
        if (!creds) return res.status(400).json({ error: 'No iScored credentials configured for this room.' });

        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
        const { buildReconcilePlan } = await import('../../services/IScoredReconcileService.js');

        const results = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
            // Rollback safety net (v2.117.0) — reconcile deletes iScored
            // entities outright, so snapshot the room first. Never throws.
            const { IScoredSnapshotService } = await import('../../services/IScoredSnapshotService.js');
            await IScoredSnapshotService.captureBeforeMutation(client, creds, 'reconcile', [roomId]);

            const iscoredGames = await client.getGamesOnIScored();
            const plan = await buildReconcilePlan(iscoredGames);
            const deletable = new Map<string, string>(); // id -> name (orphans + unmanaged only)
            for (const e of [...plan.orphans, ...plan.unmanaged]) deletable.set(e.id, e.name);

            const out: { id: string; name: string | null; deleted: boolean; reason?: string }[] = [];
            for (const id of gameIds) {
                const name = deletable.get(id);
                if (name === undefined) {
                    out.push({ id, name: null, deleted: false, reason: 'kept for safety (live game or not present on iScored)' });
                    continue;
                }
                const deleted = await client.deleteGame(id, name);
                out.push({ id, name, deleted });
            }
            return out;
        });

        const deletedCount = results.filter((r) => r.deleted).length;
        const { RoomEventService } = await import('../../services/RoomEventService.js');
        await RoomEventService.log(roomId, 'iscored_reconcile', { requested: gameIds.length, deleted: deletedCount });
        logInfo(`Admin iScored reconcile (room ${roomId}): deleted ${deletedCount}/${gameIds.length} game(s)`);
        res.json({ success: true, deletedCount, results });
    } catch (error: any) {
        logError('API Error (POST game-states/iscored-reconcile):', error);
        res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
});

// B2.2 - a live message: shown at once on every public page of this room that
// is open now, kept nowhere but the activity log. `reached` = open pages.
router.post('/:roomId/admin/room-message',
    requireAuth, requireRoomAccess('roomId'), requireNotBanned, roomMessageLimiter, async (req, res) => {
    try {
        const parsed = RoomMessageSchema.safeParse(req.body);
        // The dialog shows this as it is, so no field name in front.
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]!.message });
        const roomId = req.params.roomId as string;
        const { message } = parsed.data;
        const { emitRoomMessage } = await import('../websocket.js');
        const reached = await emitRoomMessage(roomId, message);
        void ActivityLogService.record({
            roomId, category: 'admin', eventType: 'admin_action',
            summary: `Sent a message to the room: "${message.replace(/\n/g, ' ')}"`,
            details: { message, reached },
        });
        res.json({ reached });
    } catch (error) {
        logError('API Error (POST rooms/:roomId/admin/room-message):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
