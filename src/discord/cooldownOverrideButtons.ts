import { PermissionFlagsBits, type ButtonInteraction } from 'discord.js';
import { parseCooldownButton, type CooldownButton } from '../utils/cooldownOverrideButtons.js';
import { CooldownOverrideError, CooldownOverrideService } from '../services/CooldownOverrideService.js';
import { checkPickQueueEligibility, pickInCooldown, pollPickedRefusal } from '../services/PickQueueService.js';
import { AdminService } from '../services/AdminService.js';
import { ActivityLogService } from '../services/ActivityLogService.js';
import { BanService } from '../services/BanService.js';
import { RoomAccessService } from '../services/RoomAccessService.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';
import { getDatabase } from '../database/database.js';
import { guildInteractionBlockReason } from '../utils/discord.js';
import { commandPolicyDecision, memberRoleIdsOf } from '../utils/discordCommandPolicy.js';
import { DISCORD_WRITE_NOT_A_MEMBER_MESSAGE, validateDiscordWriteTarget } from '../utils/discordWriteTarget.js';
import { logError, logInfo } from '../utils/logger.js';

/**
 * The buttons of the cooldown exception flow (A6), answered on press from the
 * button's id alone, so one on a post from before a restart still works.
 *
 * A press is a command in all but name, so it passes the same gates: the
 * linked room's Discord switch and suspension, the room's command policy
 * (`nominate-picker` for an admin's answer, `pick-game` for a player's own
 * pick) and the cross-room write guard. "Allow once" and "Deny" also need the
 * person to be an admin of THAT room, or of the Discord server it is linked to.
 * Every answer is private.
 */

type Gate = { ok: true } | { ok: false; message: string };
const no = (message: string): Gate => ({ ok: false, message });

async function roomOf(button: CooldownButton): Promise<string | null> {
    if ('requestId' in button) return CooldownOverrideService.roomOf({ requestId: button.requestId });
    if ('gameId' in button) return CooldownOverrideService.roomOf({ gameId: button.gameId });
    const db = await getDatabase();
    return (await db.get('SELECT game_room_id FROM tournaments WHERE id = ?', button.tournamentId))?.game_room_id ?? null;
}

async function mayPress(interaction: ButtonInteraction, deciding: boolean, roomId: string): Promise<Gate> {
    const userId = interaction.user.id;
    if (interaction.guildId) {
        const blocked = await guildInteractionBlockReason(interaction.guildId);
        if (blocked) return no(blocked);
        const policy = await commandPolicyDecision(
            interaction.guildId, userId, deciding ? 'nominate-picker' : 'pick-game',
            interaction.channelId, memberRoleIdsOf(interaction.member), undefined, deciding,
        );
        if (policy.refusal) return no(policy.refusal);
        const target = await validateDiscordWriteTarget(roomId, interaction.guildId, userId);
        if (!target.allowed) {
            return no(target.denial === 'not_a_member' ? DISCORD_WRITE_NOT_A_MEMBER_MESSAGE
                : target.denial === 'suspended' ? 'This room is suspended. Picks are closed.'
                : 'That pick belongs to a room this server is not linked to.');
        }
    } else if (await RoomAccessService.isSuspended(roomId)) {
        return no('This room is suspended. Picks are closed.');
    }
    if ((await BanService.isIdentityBanned(userId, roomId)).banned) return no('You are banned from this room.');

    if (!deciding) {
        const access = await RoomAccessService.checkMayWrite(roomId, userId);
        return access.ok ? access : no(access.message);
    }
    const isAdmin = (interaction.guildId && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
        || (await AdminService.getRoomsForDiscordUser(userId)).includes(roomId)
        || await AdminService.isSuperAdmin(userId);
    return isAdmin ? { ok: true } : no('Only the room\'s admins can answer this.');
}

async function answer(interaction: ButtonInteraction, button: CooldownButton, roomId: string): Promise<string> {
    const userId = interaction.user.id;
    if (button.kind === 'allow' || button.kind === 'deny') {
        const r = await CooldownOverrideService.resolve({
            requestId: button.requestId, roomId, decision: button.kind === 'allow' ? 'approved' : 'denied',
            by: { userId, name: interaction.user.username }, via: 'discord',
        });
        if (button.kind === 'deny') return `Denied. **${r.gameName}** stays in their queue until its cooldown ends.`;
        return r.started
            ? `Allowed. They had an open pick in **${r.tournamentName}**, so **${r.gameName}** is live now.`
            : `Allowed once. **${r.gameName}** plays at their next turn in **${r.tournamentName}**.`;
    }
    if (button.kind === 'ask') {
        const r = await CooldownOverrideService.request({ gameId: button.gameId, userId });
        return `Asked. The room's admins decide whether **${r.gameName}** may play once in **${r.tournamentName}** before its cooldown ends.`;
    }

    const poll = await pollPickedRefusal(button.tournamentId);
    if (poll) return poll;
    const db = await getDatabase();
    const gameName = button.gameName
        ?? (await db.get('SELECT name FROM global_games WHERE id = ?', button.globalGameId))?.name;
    if (!gameName) return 'That game is not in the catalogue any more. Use `/pick-game` again.';
    const pick = { roomId, tournamentId: button.tournamentId, gameName, forUserId: userId, globalGameId: button.globalGameId };
    const refusal = await checkPickQueueEligibility(pick);
    if (refusal.ok) return `**${gameName}** is not in cooldown any more. Use \`/pick-game\` to pick it.`;
    if (refusal.reason !== 'COOLDOWN') return refusal.message;
    const outcome = await pickInCooldown({ ...pick, onCooldown: button.kind === 'waitask' ? 'ask' : 'wait', refusal });
    if (outcome.kind === 'refused') return outcome.message;
    await RoomMembershipService.addMember(userId, roomId, 'submission');
    if (outcome.kind === 'activated') return `**${outcome.gameName}** is live now in **${outcome.tournamentName}**.`;
    const days = outcome.daysLeft ?? 0;
    return `**${outcome.gameName}** is in your queue for **${outcome.tournamentName}** and waits for its cooldown (${days} day${days === 1 ? '' : 's'} left).`
        + (outcome.asked ? ' The room\'s admins have your request.' : '')
        + (outcome.askError ? ` No request was sent: ${outcome.askError}` : '');
}

/** True when the pressed button was one of these (and has been answered). */
export async function handleCooldownButton(interaction: ButtonInteraction): Promise<boolean> {
    const button = parseCooldownButton(interaction.customId);
    if (!button) return false;
    const deciding = button.kind === 'allow' || button.kind === 'deny';
    try {
        await interaction.deferReply({ ephemeral: true });
        const roomId = await roomOf(button);
        if (!roomId) {
            await interaction.editReply(deciding ? 'That request is gone.' : 'That pick is not in your queue any more.');
            return true;
        }
        const gate = await mayPress(interaction, deciding, roomId);
        if (!gate.ok) {
            void ActivityLogService.record({
                roomId, category: 'bot', eventType: 'command_refused', severity: 'problem', userId: interaction.user.id,
                summary: `Cooldown exception button refused: ${gate.message}`, details: { command: `button ${button.kind}`, reasons: [gate.message] },
            });
            await interaction.editReply(gate.message);
            return true;
        }
        const text = await answer(interaction, button, roomId);
        logInfo(`Cooldown exception button "${button.kind}" pressed by ${interaction.user.id}.`);
        await interaction.editReply({ content: text, allowedMentions: { parse: [] } });
    } catch (err) {
        if (!(err instanceof CooldownOverrideError)) logError('A cooldown exception button failed:', err);
        const text = err instanceof CooldownOverrideError ? err.message : 'That did not work. Try again, or use the room\'s Picks page.';
        await interaction.editReply({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
    }
    return true;
}
