import {
    ChatInputCommandInteraction, SlashCommandBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ModalBuilder, TextInputBuilder, TextInputStyle,
    ComponentType,
} from 'discord.js';
import { Command } from './index.js';
import { getDatabase } from '../../database/database.js';
import { getTerminology } from '../../utils/terminology.js';
import { logInfo, logWarn, logError } from '../../utils/logger.js';
// IScoredClient construction is owned by IScoredSessionRegistry.
import { LeaderboardService } from '../../services/LeaderboardService.js';
import { checkCooldown, shortenCooldown } from '../../utils/cooldown.js';
import { normalizeSubmitterUserId } from '../../services/SubmissionContextService.js';
import { trackBackground } from '../../utils/backgroundTasks.js';
import { BanService } from '../../services/BanService.js';
import { ScoreProvenanceService } from '../../services/ScoreProvenanceService.js';
import { getEngineDisplay, getDeviceDisplay, UNKNOWN, isCanonicalEngine } from '../../utils/scoreProvenance.js';
import {
    resolveGuildReadScope, buildGuildScopedRoomSqlFilter,
    DISCORD_GUILD_NOT_LINKED_MESSAGE, notMemberMessage, type GuildReadScope,
} from '../../utils/discordRoomFilter.js';
import { openCardSql } from '../../utils/openCard.js';
import { choiceLabel } from '../gameAutocomplete.js';
import { resolveSubmissionGame } from '../../services/SubmissionGameResolver.js';
import fs from 'fs/promises';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { PreferencesService } from '../../services/PreferencesService.js';
import { ActivityLogService, fmtScore } from '../../services/ActivityLogService.js';
import { containsBlockedTerm } from '../../utils/contentBlocklist.js';
import { accountSettingsUrl } from '../../utils/publicLinks.js';
import { escapeMd } from '../../utils/runRecapText.js';

/** The one games row the score is written to, whichever gate named it. */
interface SubmitGame {
    id: string;
    /**
     * S23.1 (v2.73.0): nullable. A standalone room's games are never pushed
     * to iScored; the sync below is a conditional step, not a precondition.
     */
    iscored_id: string | null;
    tournament_id: string;
    tournament_name: string;
    game_room_id: string;
}

/** An open card this server may submit to. */
export interface SubmitCandidate {
    id: string;
    name: string;
    tournament_id: string;
    tournament_name: string;
    game_room_id: string;
    room_name: string;
}

/**
 * E1: a `game` choice whose name several open cards share carries the card's
 * id as `game:<id>`. A name only one card holds stays a plain name, so a
 * hand-typed name still works.
 */
export const SUBMIT_CHOICE_PREFIX = 'game:';

/**
 * The open cards in this server's rooms: all of them, or the ones a `game`
 * option value names (a `game:<id>` choice, else a typed name). More than one
 * row means the name alone does not say which tournament the player means.
 * A room-less Throwdown is never one: it has its own submit page.
 */
export async function findSubmitCandidates(scope: GuildReadScope, input?: string): Promise<SubmitCandidate[]> {
    const db = await getDatabase();
    const { sql: scopeFilter, params } = buildGuildScopedRoomSqlFilter('t.game_room_id', scope);
    const gameId = pickedGameId(input);
    const match = input === undefined ? '' : gameId ? 'AND g.id = ?' : 'AND LOWER(g.name) = LOWER(?)';
    return db.all<SubmitCandidate[]>(
        `SELECT g.id, g.name, t.id AS tournament_id, t.name AS tournament_name, t.game_room_id, gr.name AS room_name
           FROM games g
           JOIN tournaments t ON t.id = g.tournament_id
           JOIN game_rooms gr ON gr.id = t.game_room_id
          WHERE ${openCardSql('g', 't')} ${scopeFilter} ${match}
          ORDER BY t.display_order ASC, g.name ASC`,
        ...params, ...(input === undefined ? [] : [gameId ?? input.trim()]),
    );
}

function pickedGameId(input: string | undefined): string | null {
    return input?.startsWith(SUBMIT_CHOICE_PREFIX) ? input.slice(SUBMIT_CHOICE_PREFIX.length) : null;
}

/** "Weekly Grind", or "Weekly Grind, RTX Pinball" when the list spans rooms. */
function candidateLabel(c: SubmitCandidate, all: SubmitCandidate[]): string {
    return all.some(o => o.game_room_id !== c.game_room_id) ? `${c.tournament_name}, ${c.room_name}` : c.tournament_name;
}

/** The private reply for a typed name several tournaments are running: ask, never guess. */
function ambiguousNameReply(gameName: string, candidates: SubmitCandidate[]): string {
    return `**${gameName}** is running in more than one tournament, so your score was not submitted:\n`
        + candidates.map(c => `- ${candidateLabel(c, candidates)}`).join('\n')
        + '\nRun /submit-score again and choose the game from the list that opens as you type. Each choice names its tournament.';
}

/**
 * The player's own linked name this score goes under, or null when they hold
 * none. Never a choice (E29): the website has none either. With several, the
 * one they use in this room wins, then this login's own, then the oldest. A
 * blocked name counts only where it is already theirs in the room, as on the web.
 */
async function linkedSubmitName(userId: string, roomId: string): Promise<string | null> {
    const db = await getDatabase();
    const { IdentityLinkService } = await import('../../services/IdentityLinkService.js');
    const ids = Array.from(await IdentityLinkService.expandCandidates(userId));
    const marks = ids.map(() => '?').join(', ');
    const rows = await db.all<Array<{ name: string; here: number }>>(
        `SELECT um.iscored_username AS name,
                EXISTS (SELECT 1 FROM room_members rm
                         WHERE rm.room_id = ? AND rm.user_id IN (${marks})
                           AND LOWER(rm.display_name) = LOWER(um.iscored_username)) AS here
           FROM user_mappings um
          WHERE um.discord_user_id IN (${marks})
          ORDER BY here DESC, um.discord_user_id = ? DESC, um.created_at, um.rowid`,
        roomId, ...ids, ...ids, userId,
    );
    return rows.find(r => r.here || !containsBlockedTerm(r.name))?.name ?? null;
}

/**
 * The name a player with no linked name submits under: the one the website
 * would use (`UserProfileService.resolveSubmitName`, the Discord name last),
 * kept as their name in this room so a new nickname never changes it, and
 * claimed through `IdentityClaimService.claim`. A refused claim never costs the
 * score: it only decides the name it is saved under, and `note` tells the player.
 * `null` = the name is on the blocked-words list, which the website refuses too.
 */
export async function claimSubmitName(
    userId: string, roomId: string, discordName: string,
): Promise<{ username: string; note: string | null } | null> {
    const { IdentityClaimService, ClaimError } = await import('../../services/IdentityClaimService.js');
    const { UserProfileService } = await import('../../services/UserProfileService.js');
    const db = await getDatabase();

    const wanted = await UserProfileService.resolveSubmitName({ discordUserId: userId, roomId, jwtUsername: discordName });
    const username = await freeRoomName(userId, roomId, wanted);
    if (username === null) return null;
    if (username !== wanted) {
        return { username, note: `The name **${escapeMd(wanted)}** belongs to another player, so this score is saved as **${escapeMd(username)}**. If that name is yours, ask a room admin.` };
    }

    const waiting = `Your scores are saved as **${escapeMd(username)}**. A room admin still has to confirm that name is yours.`;
    try {
        // The claim matches against the player's own Discord name, which only
        // this fills in for someone who never logged in on the web.
        await UserProfileService.hydrateFromDiscord(userId);

        // Only their Discord name is worth an admin's time; any other is
        // linked when it is provably theirs, and otherwise just used.
        if (username !== discordName && !(await IdentityClaimService.matchReasonFor(userId, username))) {
            return { username, note: null };
        }

        // An admin already said no: don't file the same request on every score.
        const rejected = await db.get(
            `SELECT 1 FROM identity_claims WHERE claimant_user_id = ? AND LOWER(iscored_username) = LOWER(?) AND status = 'rejected'`,
            userId, username,
        );
        if (rejected) return { username, note: null };

        const outcome = await IdentityClaimService.claim(userId, roomId, username);
        return { username, note: outcome.result === 'pending' ? waiting : null };
    } catch (err) {
        if (err instanceof ClaimError && err.code === 'ALREADY_PENDING') return { username, note: waiting };
        logError('/submit-score: name claim failed (score continues):', err);
        return { username, note: null };
    }
}

/** Is this name linked to another account, or another player's name in this room? */
async function nameHeldByOther(userId: string, roomId: string, name: string): Promise<boolean> {
    const db = await getDatabase();
    const { IdentityLinkService } = await import('../../services/IdentityLinkService.js');
    const { RoomNameClaimService } = await import('../../services/RoomNameClaimService.js');
    const ids = await IdentityLinkService.expandCandidates(userId);
    const linked = await db.get<{ discord_user_id: string }>(
        'SELECT discord_user_id FROM user_mappings WHERE LOWER(iscored_username) = LOWER(?)', name,
    );
    if (linked) return !ids.has(linked.discord_user_id);
    const inRoom = await RoomNameClaimService.findClaimOwner(roomId, name);
    return !!inRoom && !(inRoom.kind === 'discord' && ids.has(inRoom.discordUserId));
}

/**
 * `wanted`, stepped past names another player holds, and claimed in the room:
 * `submissions` is keyed on the name, so using the holder's name would write
 * this score onto the holder's row. `null` = the name is not allowed.
 */
async function freeRoomName(userId: string, roomId: string, wanted: string): Promise<string | null> {
    const { RoomNameClaimService } = await import('../../services/RoomNameClaimService.js');
    let candidate = wanted;
    for (let n = 2; await nameHeldByOther(userId, roomId, candidate); n++) candidate = `${wanted}_${n}`;
    try {
        return (await RoomNameClaimService.resolveAndClaim(
            roomId, candidate, RoomNameClaimService.buildClaimant({ discordUserId: userId }),
        )).displayName;
    } catch (err) {
        if ((err as { code?: string }).code === 'NAME_NOT_ALLOWED') return null;
        logWarn(`/submit-score: room name "${candidate}" not claimed (score continues): ${err}`);
        return candidate;
    }
}

/** Seconds between two scores, and between tries that saved nothing (E28). */
const COOLDOWN_SEC = 30;
const RETRY_COOLDOWN_SEC = 5;

export const submitscore: Command = {
    data: new SlashCommandBuilder()
        .setName('submit-score')
        .setDescription(`Submit a score for an active ${getTerminology().game}.`)
        .addStringOption(option =>
            option.setName('game')
                .setDescription(`The active ${getTerminology().game} to submit for`)
                .setRequired(true)
                .setAutocomplete(true)
        )
        .addIntegerOption(option =>
            option.setName('score')
                .setDescription('Your score')
                .setRequired(true)
        )
        .addAttachmentOption(option =>
            option.setName('photo')
                .setDescription('A photo of your score')
                .setRequired(true)
        )
        // v2.53.0 (ADR 0016) — provenance is two questions now. BOTH carry
        // autocomplete: `platform` never did, so users had to type raw canonical
        // ids and the command mostly rejected and asked for a re-run.
        .addStringOption(option =>
            option.setName('engine')
                .setDescription('What you played on — VPX, Pinball FX, a real machine… (auto-filled when only one fits)')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option.setName('device')
                .setDescription('Hardware you played it on — PC, AtGames cabinet, VR headset… (auto-filled when only one fits)')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addBooleanOption(option =>
            option.setName('exclude_global')
                .setDescription('Don\'t post this score to the global Arcaid scoreboard')
                .setRequired(false)
        ) as SlashCommandBuilder,

    async autocomplete(interaction) {
        const focusedOption = interaction.options.getFocused(true);

        // v2.120.2 — guild-scoped autocomplete. Pre-fix the `game` list showed
        // every room's ACTIVE games plus their tournament names to any guild.
        // `null` scope (unlinked guild / DM) → empty list for every branch.
        const guildScope = await resolveGuildReadScope(interaction.guildId, interaction.user?.id);
        if (!guildScope) {
            await interaction.respond([]);
            return;
        }

        if (focusedOption.name === 'game') {
            const rows = await findSubmitCandidates(guildScope);
            const typed = focusedOption.value.toLowerCase();
            const timesListed = new Map<string, number>();
            for (const r of rows) {
                const key = r.name.toLowerCase();
                timesListed.set(key, (timesListed.get(key) ?? 0) + 1);
            }
            await interaction.respond(
                rows.filter(r => r.name.toLowerCase().includes(typed)).slice(0, 25).map(r => ({
                    name: choiceLabel(r.name, candidateLabel(r, rows), null),
                    value: timesListed.get(r.name.toLowerCase())! > 1 ? `${SUBMIT_CHOICE_PREFIX}${r.id}` : r.name,
                }))
            );
            return;
        }

        // v2.53.0 — engine/device autocomplete, resolved against the game
        // already selected in the `game` option. Uses the SAME resolver the web
        // picker's scope comes from (ScoreProvenanceService), so both surfaces
        // offer the same set — including room tags, which the old Discord path
        // never unioned.
        if (focusedOption.name === 'engine' || focusedOption.name === 'device') {
            const gameInput = interaction.options.getString('game');
            // Scoped to this server's rooms, so a typed name never discloses
            // another server's game. A name two tournaments run offers nothing:
            // which one it is decides the list.
            const candidates = gameInput ? await findSubmitCandidates(guildScope, gameInput) : [];
            if (candidates.length !== 1) {
                await interaction.respond([]);
                return;
            }
            const chosen = candidates[0]!;
            const scope = await ScoreProvenanceService.resolveForTournamentGame(
                chosen.tournament_id, chosen.name, chosen.id,
            );
            const typed = focusedOption.value.toLowerCase();

            if (focusedOption.name === 'engine') {
                const options = ScoreProvenanceService.enginesFor(scope)
                    .map(id => ({ name: getEngineDisplay(id), value: id }))
                    .filter(o => o.name.toLowerCase().includes(typed) || o.value.includes(typed))
                    .slice(0, 25);
                await interaction.respond(options);
                return;
            }

            // Device list narrows to what the already-chosen engine can run.
            const chosenEngine = interaction.options.getString('engine')
                || (ScoreProvenanceService.enginesFor(scope)[0] ?? UNKNOWN);
            const options = ScoreProvenanceService.devicesFor(scope, chosenEngine)
                .map(id => ({ name: getDeviceDisplay(id), value: id }))
                .filter(o => o.name.toLowerCase().includes(typed) || o.value.includes(typed))
                .slice(0, 25);
            await interaction.respond(options);
        }
    },

    async execute(interaction: ChatInputCommandInteraction) {
        // v2.47.0 (S22 follow-ups Workstream 1) — per-submit ban enforcement.
        // Inline check (no Express middleware chain for Discord commands).
        const banCheck = await BanService.isIdentityBanned(interaction.user.id);
        if (banCheck.banned) {
            await interaction.reply({ content: 'This account is banned.', ephemeral: true });
            return;
        }

        // Taken now, so two submits cannot run at once; a try that saves
        // nothing gives most of it back in the `finally` below.
        const remaining = checkCooldown(interaction.user.id, 'submit-score', COOLDOWN_SEC);
        let didWork = false;
        if (remaining > 0) {
            await interaction.reply({ content: `Please wait ${remaining}s before submitting another score.`, ephemeral: true });
            return;
        }

        await interaction.deferReply({ ephemeral: true });

        const term = getTerminology();
        const gameInput = interaction.options.getString('game', true);
        const score = interaction.options.getInteger('score', true);
        const photo = interaction.options.getAttachment('photo', true);
        let engine = interaction.options.getString('engine') || undefined;
        let device = interaction.options.getString('device') || undefined;
        // v2.137.0 — Discord has no checkbox on this command unless the player
        // sets the option, so an unset option means "use my account preference".
        // This is precisely why the preference is resolved server-side: a
        // client-side default would apply on the web and be ignored here.
        const excludeGlobalOption = interaction.options.getBoolean('exclude_global');
        const excludeGlobal = await PreferencesService.resolveExcludeFromGlobal(
            interaction.user.id, excludeGlobalOption ?? undefined,
        );

        const db = await getDatabase();

        try {
            // Validate score is a positive integer
            if (score <= 0) {
                await interaction.editReply('Score must be a positive number.');
                return;
            }

            // E1: which room and name the player means, from this server's
            // open cards only. WHICH card is `resolveSubmissionGame`'s answer,
            // once, after the event gate, as on the web.
            const scope = await resolveGuildReadScope(interaction.guildId, interaction.user.id);
            if (!scope) {
                await interaction.editReply(DISCORD_GUILD_NOT_LINKED_MESSAGE);
                return;
            }
            const pickedId = pickedGameId(gameInput);
            const notFound = pickedId
                ? `That ${term.game.toLowerCase()} is no longer active. Choose it from the list again.`
                : `Could not find an active ${term.game} named '${gameInput}'.`;
            const candidates = await findSubmitCandidates(scope, gameInput);
            if (candidates.length === 0) {
                await interaction.editReply(scope.notMemberOf.length > 0 ? `${notFound}\n${notMemberMessage(scope.notMemberOf)}` : notFound);
                return;
            }
            const { game_room_id: roomId, name: gameName } = candidates[0]!;
            if (candidates.some(c => c.game_room_id !== roomId)) {
                await interaction.editReply(ambiguousNameReply(gameName, candidates));
                return;
            }

            // Drift-audit fix — every Discord write re-checks its room
            // (suspended, Discord off, another server's); see discordWriteTarget.ts.
            const { validateDiscordWriteTarget, DISCORD_WRITE_NOT_A_MEMBER_MESSAGE } = await import('../../utils/discordWriteTarget.js');
            const targetCheck = await validateDiscordWriteTarget(roomId, interaction.guildId, interaction.user.id);
            if (!targetCheck.allowed) {
                await interaction.editReply(
                    targetCheck.denial === 'suspended'
                        ? 'This room has been suspended pending review. Score submission is disabled.'
                        : targetCheck.denial === 'not_a_member' ? DISCORD_WRITE_NOT_A_MEMBER_MESSAGE : "That game belongs to a room this server isn't linked to."
                );
                return;
            }

            // v2.49.0 (room-tier bans) — the initial ban check above (before
            // the game/room was known) can only see GLOBAL bans. Now that the
            // game's room is resolved, re-check room-aware so a room-scoped
            // ban also blocks this submission.
            const roomBanCheck = await BanService.isIdentityBanned(interaction.user.id, roomId);
            if (roomBanCheck.banned) {
                await interaction.editReply('This account is banned.');
                return;
            }

            // v2.213.0 - a room whose JOIN_POLICY requires membership
            // ('discord_role', 'approval') refuses a non-member before any
            // write, same gate as the web submit routes.
            const { RoomAccessService } = await import('../../services/RoomAccessService.js');
            const access = await RoomAccessService.checkMayWrite(roomId, interaction.user.id);
            if (!access.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, null, gameName, score, 'membership', access.message);
                await interaction.editReply(access.message);
                return;
            }

            // v2.135.0 (ADR 0017) — Live Event window enforcement, before ANY
            // write. A live round wins over a rotation card of the same name
            // (the gate's precedence rule), exactly as on the web.
            const { checkEventSubmission, checkAttemptLimitSubmission, checkSanctionedTypedSubmission } = await import('../../services/EventSubmissionGate.js');
            const gate = await checkEventSubmission({ roomId, gameName, userId: interaction.user.id });
            if (!gate.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, null, gameName, score, 'event', gate.message ?? null);
                await interaction.editReply(gate.message!);
                return;
            }

            // E1: the ONE resolution everything below uses. The web falls back
            // to the longest-running card when no card id came with the score;
            // here the player can say which, so an ambiguous name is asked back.
            const resolved = gate.event ? null : await resolveSubmissionGame({ roomId, gameName, gameId: pickedId });
            if (resolved?.ambiguous) {
                await interaction.editReply(ambiguousNameReply(gameName, candidates));
                return;
            }
            if (!gate.event && (resolved?.status !== 'ACTIVE' || (pickedId && resolved.id !== pickedId))) {
                await interaction.editReply(notFound);
                return;
            }
            const game = (await db.get<SubmitGame>(
                `SELECT g.id, g.iscored_id, g.tournament_id, t.name AS tournament_name, t.game_room_id
                   FROM games g JOIN tournaments t ON t.id = g.tournament_id
                  WHERE g.id = ?`,
                gate.event?.gameId ?? resolved!.id,
            ))!;

            // v2.167.0 (ADR 0029) — a tournament that limits attempts takes
            // Castcade scores only; a typed score has no game start to count.
            const attemptGate = await checkAttemptLimitSubmission(game.tournament_id);
            if (!attemptGate.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, game, gameName, score, 'limited attempts', attemptGate.message);
                await interaction.editReply(attemptGate.message);
                return;
            }
            // W146 (owner 2026-12-14, ADR 0027 amended) - a Sanctioned tournament
            // takes only machine-reported scores; the reply says why.
            const sanctionedGate = await checkSanctionedTypedSubmission(game.tournament_id);
            if (!sanctionedGate.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, game, gameName, score, 'sanctioned', sanctionedGate.message);
                await interaction.editReply(sanctionedGate.message);
                return;
            }
            // v2.179.0 (W39, ADR 0033 §6) — invite-only: the roster's scores only.
            const { TournamentEntryService } = await import('../../services/TournamentEntryService.js');
            const rosterGate = await TournamentEntryService.checkRosterSubmission(game.tournament_id, interaction.user.id);
            if (!rosterGate.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, game, gameName, score, 'roster', rosterGate.message);
                await interaction.editReply(rosterGate.message);
                return;
            }

            // v2.53.0 (ADR 0016): resolve the engine + device scope for this
            // game. `resolveForTournamentGame` unions the room's game tags —
            // pre-v2.53.0 this command read `global_games.platforms` alone while
            // the web path unioned tags, so a room-tagged platform was
            // submittable on web and rejected here. Both surfaces now resolve
            // the same set.
            const platformScope = await ScoreProvenanceService.resolveForTournamentGame(game.tournament_id, gameName, game.id);
            if (platformScope.submittable.length === 0) {
                await interaction.editReply(`No platforms are configured for **${gameName}**. Ask an admin to set them up.`);
                return;
            }

            // Auto-fill each axis when only one option is valid, so the common
            // single-engine / single-device case stays a one-shot command.
            const engineOptions = ScoreProvenanceService.enginesFor(platformScope);
            if (!engine) {
                if (engineOptions.length === 1) {
                    engine = engineOptions[0];
                } else {
                    await interaction.editReply(
                        `**${gameName}** is playable on more than one engine. Re-run /submit-score with \`engine:\` set to one of: ${engineOptions.map(getEngineDisplay).join(', ')}.`,
                    );
                    return;
                }
            }
            const deviceOptions = ScoreProvenanceService.devicesFor(platformScope, engine!);
            if (!device) {
                if (deviceOptions.length === 1) {
                    device = deviceOptions[0];
                } else {
                    await interaction.editReply(
                        `Which device did you play **${gameName}** on? Re-run /submit-score with \`device:\` set to one of: ${deviceOptions.map(getDeviceDisplay).join(', ')}.`,
                    );
                    return;
                }
            }

            const provenance = ScoreProvenanceService.validate(platformScope, engine, device);
            if (!provenance.ok) {
                logDiscordScoreRefusal(interaction.user.id, roomId, game, gameName, score, 'platform', provenance.error);
                await interaction.editReply(provenance.error);
                return;
            }
            engine = provenance.engine;
            device = provenance.device;
            const platform = provenance.platform;

            // E29: the server decides the name, as on the website: a linked
            // name, else the first-time claim. A name the player sends is ignored.
            let username = await linkedSubmitName(interaction.user.id, roomId);
            let nameNote: string | null = null;
            if (!username) {
                const member = await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
                // The website knows the Discord name only, so a blocked nickname gives way to it.
                const nickname = containsBlockedTerm(member?.displayName) ? null : member?.displayName;
                const claimed = await claimSubmitName(
                    interaction.user.id, roomId, nickname || interaction.user.displayName,
                );
                if (!claimed) {
                    logDiscordScoreRefusal(interaction.user.id, roomId, game, gameName, score, 'name', "This name isn't allowed.");
                    await interaction.editReply(
                        "Your score was not saved, because the name it would go under isn't allowed here. "
                        + `Set a display name at ${accountSettingsUrl()} (sign in with Discord), then run /submit-score again.`,
                    );
                    return;
                }
                username = claimed.username;
                nameNote = claimed.note;
            }

            // Past every "run it again" reply: from here the try counts.
            didWork = true;

            // Download Photo
            const photoRes = await fetch(photo.url);
            const arrayBuffer = await photoRes.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            const ext = path.extname(photo.name) || '.jpg';
            const tempPhotoPath = path.join(process.cwd(), 'data', `${uuidv4()}${ext}`);

            await fs.writeFile(tempPhotoPath, buffer);

            try {
                // Record internally (use sync-compatible ID so sync won't create a duplicate)
                const submittedByUserId = normalizeSubmitterUserId(interaction.user.id);
                const submittedByAnonymousName = submittedByUserId ? null : username!;
                await db.run(
                    `INSERT INTO submissions (
                        id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp,
                        submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                        submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                        engine, device
                     )
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET score = MAX(score, excluded.score), discord_user_id = excluded.discord_user_id, photo_url = excluded.photo_url,
                        -- v2.53.0: the two upsert families disagreed (this one
                        -- overwrote, the sync paths COALESCE-preserved). One rule
                        -- now: COALESCE-preserve everywhere. Behaviour here is
                        -- unchanged, since an interactive submit always supplies a
                        -- concrete value — it just can't blank anything any more.
                        platform = COALESCE(excluded.platform, submissions.platform),
                        engine = COALESCE(NULLIF(excluded.engine, 'unknown'), submissions.engine, 'unknown'),
                        device = COALESCE(NULLIF(excluded.device, 'unknown'), submissions.device, 'unknown')`,
                    `${game.id}-${username!.toLowerCase()}`, game.id, interaction.user.id, username, score, photo.url, new Date().toISOString(),
                    roomId, game.tournament_id, submittedByUserId, submittedByAnonymousName, platform,
                    engine, device,
                );

                // Log to score history
                const { ScoreHistoryService } = await import('../../services/ScoreHistoryService.js');
                const historyId = await ScoreHistoryService.log({
                    gameName, gameRoomId: roomId, gameId: game.id,
                    username: username!, discordUserId: interaction.user.id,
                    score, photoUrl: photo.url, source: 'tournament',
                    tournamentId: game.tournament_id,
                    anonymousName: submittedByAnonymousName,
                    platform,
                    engine,
                    device,
                });

                // Invalidate leaderboard cache
                await LeaderboardService.invalidate(game.id);

                // S23.2 — resulting rank for the success reply. `getForGame`
                // recomputes off the freshly-invalidated cache and returns the
                // SAME ranking the board renders (score_history filtered by
                // submitted_during_tournament_id, identity-collapsed), so the
                // number quoted here can't disagree with the leaderboard. The
                // recalculate isn't extra work — the invalidate above already
                // forced one on the next read; this just warms it.
                let rankLine = '';
                try {
                    const rankings = await LeaderboardService.getForGame(game.id);
                    const mine = rankings.find(r =>
                        (!!submittedByUserId && r.discord_user_id === submittedByUserId)
                        || r.iscored_username.toLowerCase() === username!.toLowerCase(),
                    );
                    if (mine) {
                        rankLine = mine.rank === 1
                            ? `\n> You're **#1** on **${gameName}**!`
                            : `\n> You're **#${mine.rank}** of ${rankings.length} on **${gameName}**.`;
                    }
                } catch (err) {
                    logError('Rank lookup for /submit-score reply failed (non-fatal):', err);
                }

                // Ranking group caches self-invalidate via data watermark on
                // next read — no explicit invalidation call needed (v2.10.x).

                logInfo(`Score submitted: ${username} scored ${score} on ${gameName}`);

                // B1 (ADR 0054): the same score typed into a second tournament
                // within ten minutes joined the first row's family in `log`. One
                // play: no second Lobby post, no second Global copy.
                const linkedCopy = await ScoreHistoryService.isLinkedCopy(historyId);
                // ...its Global copy only when the play already has one.
                const globalAlready = linkedCopy && await ScoreHistoryService.playHasGlobalCopy(historyId);

                // Fire-and-forget lobby feed event (tracked for test drain)
                if (!linkedCopy) trackBackground(
                    import('../../services/LobbyFeedGenerator.js')
                        .then(({ LobbyFeedGenerator }) => LobbyFeedGenerator.onScoreSubmitted({
                            gameRoomId: roomId, gameName, username: username!,
                            score, discordUserId: interaction.user.id, source: 'tournament', historyId,
                            tournamentId: game.tournament_id,
                        }))
                        .catch(() => {}),
                );

                // Fan-out to global scoreboard (best-effort — never blocks the room submission)
                try {
                    const { GlobalScoreService } = await import('../../services/GlobalScoreService.js');
                    const fanOut = globalAlready ? null : await GlobalScoreService.fanOutFromRoomSubmission({
                        gameRoomId: roomId,
                        gameName,
                        gameId: game.id,
                        playerId: interaction.user.id,
                        iscoredUsername: username!,
                        score,
                        photoUrl: photo.url,
                        excludeFromGlobal: excludeGlobal,
                        tournamentId: game.tournament_id,
                        submittedByAnonymousName: submittedByAnonymousName ?? undefined,
                        platform,
                        engine,
                        device,
                        // Discord /submit-score is a tournament submission
                        // (ADR 0016 P2 §3c).
                        source: 'tournament',
                    });
                    if (fanOut && !excludeGlobal) {
                        const { emitScoreNewGlobal } = await import('../../api/websocket.js');
                        const room = await db.get('SELECT name, slug FROM game_rooms WHERE id = ?', roomId);
                        emitScoreNewGlobal({
                            globalGameId: fanOut.globalGameId,
                            gameName: fanOut.gameName,
                            playerName: username!,
                            score,
                            engine,
                            originRoomSlug: room?.slug || null,
                            originRoomName: room?.name || null,
                        });
                    }
                } catch (err) {
                    logError('Global fan-out from /submit-score failed (non-fatal):', err);
                }

                // S23.1 — iScored sync is now a CONDITIONAL, non-fatal step that
                // runs AFTER the local write, mirroring the web paths'
                // `IScoredSubmitSync.syncScoreToIScored`: no creds (room has
                // iScored disabled/unconfigured) → silent skip with an info log;
                // any throw → logged, never surfaced as a submit failure. The
                // local row is already committed by this point, so a sync
                // outage can no longer cost the player their score.
                // (The success reply deliberately says nothing about iScored, so
                // it stays honest whether the sync ran, was skipped, or failed.)
                try {
                    const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
                    const creds = game.iscored_id ? await getIScoredCredsForRoom(roomId) : null;
                    if (!creds) {
                        logInfo(`iScored sync skipped for "${gameName}" (${game.iscored_id ? 'no creds for room' : 'game not linked to iScored'})`);
                    } else {
                        // Route through the registry so this can't race with
                        // parallel maintenance fires on the same account.
                        const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
                        await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                            await client.submitScore(game.iscored_id!, username!, score, tempPhotoPath);
                        });
                    }
                } catch (err) {
                    logError(`iScored sync failed for "${gameName}" by ${username} (non-fatal):`, err);
                }

                // Build web UI tip with room slug
                let webTip = '';
                try {
                    const roomRow = await db.get('SELECT slug FROM game_rooms WHERE id = ?', roomId);
                    const publicUrl = process.env.PUBLIC_URL || 'https://arcaid.app';
                    if (roomRow?.slug) {
                        webTip = `\n> **Tip:** You can also submit scores and pick games at ${publicUrl}/${roomRow.slug}`;
                    }
                } catch { /* non-critical */ }

                await interaction.editReply(`Successfully submitted your score of **${score.toLocaleString()}** to **${gameName}** (${game.tournament_name})!${rankLine}${nameNote ? `\n> ${nameNote}` : ''}${webTip}`);

                // Send rating follow-up (fire-and-forget, don't block the score confirmation)
                trackBackground(sendRatingFollowUp(interaction, gameName, username!, roomId, engine, game.id).catch(err => {
                    logError('Error in rating follow-up:', err);
                }));
            } finally {
                // Always cleanup temp photo, even on error
                await fs.unlink(tempPhotoPath).catch(() => {});
            }

        } catch (error) {
            logError('Error in /submit-score:', error);
            await interaction.editReply('An error occurred while submitting your score.');
        } finally {
            if (!didWork) shortenCooldown(interaction.user.id, 'submit-score', COOLDOWN_SEC, RETRY_COOLDOWN_SEC);
        }
    },
};

/**
 * After a successful score submission, send an ephemeral follow-up asking the user to rate the game.
 * Flow: Star buttons (1-5) + Skip → if rated, show comment modal → done.
 * Buttons auto-expire after 5 minutes with no action needed.
 */
async function sendRatingFollowUp(
    interaction: ChatInputCommandInteraction,
    gameName: string,
    username: string,
    gameRoomId: string,
    engine?: string,
    /** The game the score went to: its catalogue link decides what is rated. */
    gameId?: string,
) {
    const uniqueId = uuidv4().slice(0, 8);

    // Build star rating buttons (1-5) in first row, Skip in second row
    // Discord allows max 5 buttons per ActionRow
    const starRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...[1, 2, 3, 4, 5].map(n =>
            new ButtonBuilder()
                .setCustomId(`rate_${uniqueId}_${n}`)
                .setLabel(`${n} ⭐`)
                .setStyle(ButtonStyle.Primary)
        ),
    );
    const skipRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`rate_${uniqueId}_skip`)
            .setLabel('Skip')
            .setStyle(ButtonStyle.Secondary),
    );

    const followUp = await interaction.followUp({
        content: `**Rate ${gameName}!** How would you rate this game?`,
        components: [starRow, skipRow],
        ephemeral: true,
    });

    // Collect a single button click (5 min timeout)
    const collector = followUp.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 5 * 60 * 1000,
        max: 1,
    });

    collector.on('collect', async (btnInteraction) => {
        const customId = btnInteraction.customId;

        // v2.47.0 (S22 follow-ups Workstream 1) — this collector can fire up
        // to 5 minutes after the score submission it followed, so re-check:
        // a ban placed in that window must still block the rating/comment
        // writes below. v2.49.0: room-aware, using the room the score was
        // actually submitted to.
        const banCheck = await BanService.isIdentityBanned(interaction.user.id, gameRoomId);
        if (banCheck.banned) {
            await btnInteraction.update({ content: 'This account is banned.', components: [] });
            return;
        }

        // Skip button — no rating, no modal
        if (customId.endsWith('_skip')) {
            await btnInteraction.update({
                content: 'No problem! You can rate anytime on the web.',
                components: [],
            });
            return;
        }

        // Parse rating value
        const ratingStr = customId.split('_').pop();
        const rating = parseInt(ratingStr || '0', 10);
        if (rating < 1 || rating > 5) return;

        // Save the rating.
        try {
            const { RatingService } = await import('../../services/RatingService.js');
            const { PlatformUnsupportedError } = await import('../../utils/ratingTarget.js');
            // C2.2 - the stars rate the ENGINE the score was just
            // submitted on; a room-only game has no platform axis, so it
            // falls back to the general rating.
            const platform = engine && isCanonicalEngine(engine) ? engine.trim().toLowerCase() : '';
            try {
                await RatingService.setRating(gameRoomId, gameName, interaction.user.id, rating, platform, gameId);
            } catch (err) {
                if (!(err instanceof PlatformUnsupportedError) || platform === '') throw err;
                await RatingService.setRating(gameRoomId, gameName, interaction.user.id, rating, '', gameId);
            }
            logInfo(`Game rated: ${interaction.user.tag} gave ${gameName} ${rating} stars`);
        } catch (err) {
            logError('Error saving rating:', err);
        }

        // Show comment modal
        const modalId = `comment_${uniqueId}`;
        const modal = new ModalBuilder()
            .setCustomId(modalId)
            .setTitle(`${gameName} — Leave a Comment`)
            .addComponents(
                new ActionRowBuilder<TextInputBuilder>().addComponents(
                    new TextInputBuilder()
                        .setCustomId('comment_body')
                        .setLabel('Any tips or comments? (optional)')
                        .setStyle(TextInputStyle.Paragraph)
                        .setMaxLength(500)
                        .setRequired(false)
                        .setPlaceholder('Share a pro tip or leave a comment...')
                ),
            );

        await btnInteraction.showModal(modal);

        // Update the button message to show the rating was saved
        await btnInteraction.editReply({
            content: `Thanks! You rated **${gameName}** ${'⭐'.repeat(rating)}`,
            components: [],
        });

        // Wait for modal submission (5 min timeout)
        try {
            const modalInteraction = await btnInteraction.awaitModalSubmit({
                filter: (i) => i.customId === modalId,
                time: 5 * 60 * 1000,
            });

            const commentText = modalInteraction.fields.getTextInputValue('comment_body')?.trim();
            if (commentText) {
                // v2.47.0 (S22 follow-ups L3) — the modal itself can be open
                // for up to another 5 minutes after the star-rating ban check
                // above, so re-check immediately before the write. Silent
                // drop (ephemeral notice, no comment saved) matching the
                // pattern at ~420-424. v2.49.0: room-aware.
                const modalBanCheck = await BanService.isIdentityBanned(interaction.user.id, gameRoomId);
                if (modalBanCheck.banned) {
                    await modalInteraction.reply({ content: 'This account is banned.', ephemeral: true });
                    return;
                }
                // Save the comment
                try {
                    const { CommentService } = await import('../../services/CommentService.js');
                    // The room the score went to, never a lookup by game name.
                    await CommentService.addComment(
                        gameRoomId,
                        gameName,
                        interaction.user.id,
                        username,
                        'tip',
                        commentText,
                    );
                    logInfo(`Comment saved: ${username} on ${gameName}`);
                } catch (err) {
                    logError('Error saving comment:', err);
                }
                await modalInteraction.reply({ content: 'Thanks for the feedback!', ephemeral: true });
            } else {
                await modalInteraction.reply({ content: 'No problem!', ephemeral: true });
            }
        } catch {
            // Modal timed out or was cancelled — no action needed
        }
    });

    collector.on('end', async (collected) => {
        // No button clicked: take the buttons off the rating message. Without
        // `message`, editReply would overwrite the score reply (E28).
        if (collected.size === 0) {
            await interaction.editReply({
                message: followUp,
                content: `You can rate **${gameName}** anytime on the web.`,
                components: [],
            }).catch(() => {});
        }
    });
}

/**
 * G14 (ADR 0037) - a /submit-score refused by a gate is a `problem` row in
 * the game's room activity log. Never throws.
 */
function logDiscordScoreRefusal(
    userId: string,
    roomId: string,
    game: Pick<SubmitGame, 'id' | 'tournament_id'> | null,
    gameName: string,
    score: number,
    gate: string,
    message: string | null,
): void {
    void ActivityLogService.record({
        roomId,
        category: 'score',
        eventType: 'score_refused',
        severity: 'problem',
        userId,
        tournamentId: game?.tournament_id ?? null,
        gameId: game?.id ?? null,
        gameName,
        source: 'discord',
        score,
        summary: `Score ${fmtScore(score)} on ${gameName} refused (${gate}, Discord /submit-score)${message ? `: ${message}` : ''}`,
        details: { gate, reasons: message ? [message] : [] },
    });
}
