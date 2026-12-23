import { getDatabase } from '../database/database.js';
import { playerKeySql } from '../utils/playerKeySql.js';
import { samePlayKeySql } from '../utils/samePlay.js';
import { LobbyFeedService } from './LobbyFeedService.js';
import { NotificationService } from './NotificationService.js';
import { UserProfileService } from './UserProfileService.js';
import { AchievementService } from './AchievementService.js';
import { StatsService } from './StatsService.js';
import { logError } from '../utils/logger.js';
import { emitScoreNew } from '../api/websocket.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { gamePageUrl } from '../utils/publicLinks.js';
import { escapeMd } from '../utils/runRecapText.js';
import { getRoomTableStandings, type TableStanding } from './RoomTableStandings.js';

interface ScoreSubmittedParams {
    gameRoomId: string;
    gameName: string;
    username: string;
    score: number;
    discordUserId?: string;
    /** With source `'atgames'`: the AtGames account, who an unlinked score belongs to. */
    atgamesAccount?: number;
    /** `'vpx'` = an Arcaid Witness play (W115); `'atgames'` = pulled from an AtGames private tournament (A44). */
    source: 'community' | 'tournament' | 'sync' | 'vpx' | 'atgames';
    /**
     * E25: the `score_history` row this score was written as (what
     * `ScoreHistoryService.log` returned). The score is judged against the
     * standings just before this row. `null` = `log` dropped it as a
     * duplicate: not a new score, so it can take nothing from anybody.
     */
    historyId: number | null;
    /**
     * v2.155.2 — the tournament this score was ACTUALLY written to, when the
     * caller already resolved one (`CommunityScoreService.submitScore` passes
     * its own already-resolved `options.tournamentId`, Discord
     * `/submit-score` its resolved game's). Threaded through to
     * `RotationNudgeService.evaluateSubmitter` so the rotation nudge evaluates
     * against the SAME tournament, not a second by-name lookup that could
     * disagree in a room with two ACTIVE games sharing this name. `undefined`
     * (the sync poller) keeps that service's own
     * by-name resolution unchanged.
     */
    tournamentId?: string | null;
}

export class LobbyFeedGenerator {
    /**
     * Generate lobby feed events when a score is submitted.
     * Called fire-and-forget from all score submission paths.
     * Never throws — all errors are silently logged.
     */
    static async onScoreSubmitted(params: ScoreSubmittedParams): Promise<void> {
        try {
            const { gameRoomId, gameName, username, score, discordUserId, historyId, tournamentId } = params;

            // Resolve the user-chosen global display name when the submitter is
            // Discord-linked; otherwise fall back to the iScored alias. All
            // user-facing strings below render `displayName`.
            const displayName = discordUserId
                ? (await UserProfileService.getDisplayName(discordUserId)) ?? username
                : username;

            // S4: live scoreboard toast (room-scoped, fire-and-forget). Separate
            // from the lobby-feed config below — the toast fires for every new
            // score regardless of which feed event types a room has enabled.
            try { emitScoreNew(gameRoomId, { gameName, playerName: displayName, score }); } catch { /* never block on a toast */ }

            // Check which event types are enabled for this room
            const enabledTypes = await LobbyFeedService.getEnabledTypes(gameRoomId);

            const db = await getDatabase();

            // E25 — what THIS score did: the standings as of its own row,
            // against the standings just before it. Never ask whether the
            // player's best is #1: that is true of every lower game the #1
            // player goes on to play. And never read the table as it is now:
            // this runs after the write, and a cabinet that was offline sends
            // many games at once, so later ones may already be in it.
            const standings = await getRoomTableStandings(gameRoomId, gameName, historyId);
            const before = historyId === null ? [] : await getRoomTableStandings(gameRoomId, gameName, historyId - 1);

            // An AtGames name identifies nobody (A44), on either side of the
            // comparison: those scores are matched by account id alone.
            const fromAtGames = params.source === 'atgames';
            const unlinkedAtGames = fromAtGames && !discordUserId;
            const playerId = unlinkedAtGames ? `atgames:${params.atgamesAccount}` : discordUserId;
            const playerKey = username.toLowerCase();
            const isPlayer = (s: TableStanding) =>
                (!fromAtGames && !s.fromAtGames && s.name.toLowerCase() === playerKey)
                || (!!playerId && (s.key === playerId || s.mappedUserId === playerId));
            const currentRank = standings.findIndex(isPlayer) + 1;
            const previousRank = before.findIndex(isPlayer) + 1; // 0 = was not on the board
            const formattedScore = score.toLocaleString();

            // Two different facts:
            //   • isNewRoomTop: this score beat the room's best (a tie does
            //     not), the holder raising their own record included. It drives
            //     the trophy and the `new_high_score` feed line;
            //   • dethroned: the OTHER player it took #1 from, or null. It
            //     drives the DM and the Discord post's "took #1 from" clause.
            // The feed line stays gated on the room's cosmetic toggle; the DM
            // is not, so turning the line off never silences the DM.
            const previousTop = before[0];
            const isNewRoomTop = currentRank === 1 && standings.some(s => !isPlayer(s))
                && previousTop !== undefined && score > previousTop.score;
            const dethroned = isNewRoomTop && !isPlayer(previousTop) ? previousTop : null;

            // S13 — trophy case: room record achievement, independent of the
            // feed toggle (same independence pattern as the dethrone DM below —
            // disabling the cosmetic feed event must never silently lose the
            // achievement). Trophies without an account are found by name, so an
            // unlinked AtGames score earns none.
            if (isNewRoomTop && !unlinkedAtGames) {
                trackBackground(AchievementService.award({
                    gameRoomId,
                    discordUserId,
                    iscoredUsername: username,
                    type: 'room_record',
                    gameName,
                    metadata: { score },
                }).catch(() => {}));
            }

            if (isNewRoomTop && isTypeEnabled(enabledTypes, 'new_high_score')) {
                await LobbyFeedService.emit({
                    gameRoomId,
                    type: 'new_high_score',
                    icon: undefined,
                    title: `${displayName} posted ${formattedScore} on ${gameName} — new room #1!`,
                    playerId: discordUserId,
                    gameName,
                    metadata: { score, username: displayName },
                });
            }

            // Notify the dethroned #1 player via DM — NOT gated on the feed toggle.
            if (dethroned?.mappedUserId) {
                const room = await db.get('SELECT slug FROM game_rooms WHERE id = ?', gameRoomId);
                const link = room?.slug ? gamePageUrl(room.slug, gameName) : '';
                const margin = (score - dethroned.score).toLocaleString();
                const dethronedId = dethroned.mappedUserId;
                trackBackground(NotificationService.notify({
                    userId: dethronedId,
                    type: 'rankDethroned',
                    message: `You've been dethroned on **${escapeMd(gameName)}**! ${escapeMd(displayName)} posted ${formattedScore} (beating you by ${margin}) to claim #1.${link ? `\n${link}` : ''}`,
                    roomId: gameRoomId,
                    pushUrl: link || undefined,
                }).then(async (sent) => {
                    // B32.4 - told now, so the daily "you've been passed" digest need not repeat it.
                    if (sent) await (await import('./FriendPassedService.js')).FriendPassedService.alreadyTold(dethronedId, score);
                }).catch(() => {}));
            }

            // E13 (v2.225.0) — the Discord top-N score post. NOT gated on the
            // feed toggles (same independence as the dethrone DM above); the
            // room's DISCORD_SCORE_POSTS_ENABLED switch inside the service is
            // the only gate, for every `source`. Only a score that IS the
            // player's best posts: their rank is the rank of their best, so a
            // lower re-play would announce someone else's rank. Fire-and-forget;
            // a failure can never touch the submit.
            const playerBest = currentRank > 0 ? standings[currentRank - 1]!.score : null;
            if (playerBest !== null && score >= playerBest) {
                trackBackground((async () => {
                    const { DiscordScorePostService } = await import('./DiscordScorePostService.js');
                    await DiscordScorePostService.onScoreRanked({
                        roomId: gameRoomId,
                        gameName,
                        displayName,
                        score,
                        rank: currentRank,
                        total: standings.length,
                        isNewRoomTop,
                        // Lazy: resolved only once the room switch and top-N pass.
                        resolvePreviousTopName: dethroned ? () => standingLabel(dethroned) : undefined,
                        tournamentId: tournamentId ?? null,
                        // E27: one post per player per burst, keyed on who scored.
                        playerKey: playerId ?? playerKey,
                    });
                })().catch(err => logError('Discord score post hook failed:', err)));
            }

            // E25: only a score that moved the player UP (or onto the board);
            // a lower replay leaves them where they were and is no climb.
            const climbed = historyId !== null && currentRank > 0
                && (previousRank === 0 || currentRank < previousRank);
            if (climbed && currentRank > 1 && currentRank <= 10 && isTypeEnabled(enabledTypes, 'rank_change')) {
                // Rank change (top 10 only to reduce noise). Standalone `if` (not
                // an else-if off new_high_score) so a rank-1 score with the
                // new_high_score feed DISABLED does not leak into this branch.
                await LobbyFeedService.emit({
                    gameRoomId,
                    type: 'rank_change',
                    icon: undefined,
                    title: `${displayName} climbed to #${currentRank} on ${gameName}`,
                    playerId: discordUserId,
                    gameName,
                    metadata: { score, newRank: currentRank, username: displayName },
                });
            }

            // Always emit score_posted (if enabled)
            if (isTypeEnabled(enabledTypes, 'score_posted')) {
                await LobbyFeedService.emit({
                    gameRoomId,
                    type: 'score_posted',
                    icon: undefined,
                    title: `${displayName} submitted ${formattedScore} on ${gameName}`,
                    playerId: discordUserId,
                    gameName,
                    metadata: { score, username: displayName },
                });
            }

            // Check milestones (fire-and-forget, tracked — the inner promise is
            // RETURNED so the chain settles only when checkAndEmit settles).
            // Not for AtGames: the counts are by name and hold no AtGames scores.
            if (!fromAtGames) trackBackground(
                import('./MilestoneService.js')
                    .then(({ MilestoneService }) => MilestoneService.checkAndEmit(gameRoomId, username, discordUserId))
                    .catch(() => {}),
            );

            // Rotation-readiness nudge, event trigger (b) — ROADMAP "Next-win
            // disposition + dynasty option + rotation-readiness nudge". This is
            // the shared fan-out point for ALL score submission paths
            // (community/freeplay web submits, the Discord /submit-score
            // command, and iScored sync), so hooking it here covers every
            // trigger-(b) source in one place rather than duplicating the
            // check at each call site. No-ops instantly unless `gameName`
            // matches a tournament's currently ACTIVE slot within an hour of
            // its next rotation AND this submit put `discordUserId` in 1st.
            trackBackground(
                import('./RotationNudgeService.js')
                    .then(({ RotationNudgeService }) => RotationNudgeService.evaluateSubmitter(gameRoomId, gameName, discordUserId, tournamentId))
                    .catch(() => {}),
            );

            // Friend score events + notifications (fire-and-forget, targeted per user)
            //
            // v2.70.0 privacy guard — following is global, rooms are not. A
            // player who follows someone can end up following them INTO an
            // approval-gated room they were never admitted to, and the
            // friend_score fan-out would then hand them the room's game names,
            // player names and scores through the feed and a DM. Both channels
            // are now gated on the follower being able to VIEW the origin room:
            // no view, no event AND no DM (not one or the other — the DM leaks
            // the same three facts on its own).
            //
            // Cost: `getJoinPolicy` is ONE settings read per submission, hoisted
            // out of the loop. Open rooms (the overwhelming majority) short-
            // circuit right there and pay nothing per follower — the
            // membership/admin round-trips inside `canViewRoom` only happen for
            // approval rooms, which is exactly what its own docstring asks
            // callers to do.
            if (discordUserId) {
                trackBackground(
                    import('./FriendsService.js')
                        .then(({ FriendsService }) => FriendsService.getPlayersWhoFriended(discordUserId!))
                        .then(async (friendIds) => {
                            if (friendIds.length === 0) return;

                            const { RoomAccessService } = await import('./RoomAccessService.js');
                            const gated = (await RoomAccessService.getJoinPolicy(gameRoomId)) === 'approval';

                            for (const friendId of friendIds) {
                                if (gated) {
                                    // `canViewRoom` takes a decoded token, not a
                                    // bare id. A follower is always a player by
                                    // definition here, and the real admin /
                                    // membership answers are re-read from the DB
                                    // inside — so an empty `gameRoomIds` costs
                                    // nothing but honesty (we have no token to
                                    // copy claims from).
                                    const canView = await RoomAccessService.canViewRoom(
                                        { role: 'player', gameRoomIds: [], discordId: friendId },
                                        gameRoomId,
                                    ).catch(() => false);
                                    if (!canView) continue;
                                }

                                await LobbyFeedService.emit({
                                    gameRoomId,
                                    type: 'friend_score',
                                    icon: undefined,
                                    title: `Your friend ${displayName} posted ${formattedScore} on ${gameName}`,
                                    playerId: discordUserId,
                                    gameName,
                                    targetUserId: friendId,
                                    metadata: { score },
                                });

                                // DM notification for friend score (kept per-friend
                                // best-effort — a failed DM must not skip the rest)
                                await NotificationService.notify({
                                    userId: friendId,
                                    type: 'friendScore',
                                    message: `Your friend **${escapeMd(displayName)}** just posted **${formattedScore}** on **${escapeMd(gameName)}**!`,
                                }).catch(() => {});
                            }
                        })
                        .catch(() => {}),
                );
            }

            // S14 social loops — weekly participation streak event. Detect
            // "this submission is the player's first score_history row in the
            // current week AND they had at least one row in the immediately-
            // previous week" with a cheap two-count query (the just-submitted
            // row is already in score_history by the time this runs — see
            // callers). Only fires on the week's first score so a player
            // scoring repeatedly in one week doesn't spam the feed. Without an
            // account it counts by name, which an AtGames name cannot answer.
            if (!unlinkedAtGames) {
                const playerKey = discordUserId || `iscored:${username.toLowerCase()}`;
                const weekCounts = await db.get<{ this_week: number; prev_week: number }>(`
                    SELECT
                        -- B1 (ADR 0054): one play in several tournaments counts once.
                        COUNT(DISTINCT CASE WHEN strftime('%Y-%W', created_at) = strftime('%Y-%W','now') THEN ${samePlayKeySql('score_history')} END) as this_week,
                        COUNT(DISTINCT CASE WHEN strftime('%Y-%W', created_at) = strftime('%Y-%W','now','-7 days') THEN ${samePlayKeySql('score_history')} END) as prev_week
                    FROM score_history
                    WHERE game_room_id = ?
                      AND orphaned_at IS NULL
                      AND ${playerKeySql('')} = ?
                `, gameRoomId, playerKey);

                const isFirstThisWeek = (weekCounts?.this_week ?? 0) === 1;
                const hadPrevWeek = (weekCounts?.prev_week ?? 0) > 0;

                if (isFirstThisWeek && hadPrevWeek) {
                    const { currentWeeks } = await StatsService.getParticipationStreak(playerKey, gameRoomId);
                    if (currentWeeks >= 2 && isTypeEnabled(enabledTypes, 'streak_extended')) {
                        await LobbyFeedService.emit({
                            gameRoomId,
                            type: 'streak_extended',
                            icon: undefined,
                            title: `${displayName} is on a ${currentWeeks}-week streak!`,
                            playerId: discordUserId,
                            metadata: { weeks: currentWeeks },
                        });
                    }
                }
            }

        } catch (error) {
            logError('LobbyFeedGenerator.onScoreSubmitted error:', error);
        }
    }
}

/** A standing's name through the label chain (a linked account, else the name as stored); never a raw id. */
async function standingLabel(standing: TableStanding): Promise<string> {
    if (standing.mappedUserId) {
        const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
        const label = (await resolveUserLabels([standing.mappedUserId]))[standing.mappedUserId];
        if (label) return label;
    }
    return standing.name;
}

export function isTypeEnabled(enabledTypes: string[] | null, type: string): boolean {
    if (!enabledTypes) return true; // null means all enabled
    return enabledTypes.includes(type);
}
