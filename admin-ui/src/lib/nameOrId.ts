import { looksLikeUserId } from './looksLikeUserId';

/**
 * Who an admin list row is about: their name, else the stored id. An account
 * that was deleted leaves `DELETED` or `DELETED-<n>` behind (D22).
 */
export function nameOrId(displayName: string | null | undefined, username: string | null | undefined, id: string): string {
  return displayName || username || (/^DELETED(-|$)/.test(id) ? 'Deleted account' : id);
}

/** The same where the list is about players (voters, check-ins): a name or neutral words, never the id (D24). */
export function nameOrPlayer(displayName: string | null | undefined, id: string): string {
  if (displayName && !looksLikeUserId(displayName)) return displayName;
  return /^DELETED(-|$)/.test(id) ? 'Deleted player' : 'A player';
}
