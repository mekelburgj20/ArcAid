/**
 * A55 (owner 2026-12-26): an AtGames player who has not linked their account
 * is plain text wherever a name would open a player. Their name is only the one
 * on the cabinet, and `/:slug/players/<name>` finds a room player by name, so
 * a link could open somebody else.
 *
 * Decided from identity, never from the name: the server resolves a linked
 * account to its Arcaid id, so an `atgames:<id>` here means no link. Where the
 * server says so itself (`atgames_unlinked`), that answer wins.
 */
export function isUnlinkedAtGames(player: {
  discord_user_id?: string | null;
  atgames_unlinked?: boolean;
}): boolean {
  return player.atgames_unlinked ?? /^atgames:/i.test(player.discord_user_id ?? '');
}
