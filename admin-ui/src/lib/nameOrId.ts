/**
 * Who an admin list row is about: their name, else the stored id. An account
 * that was deleted leaves `DELETED` or `DELETED-<n>` behind (D22).
 */
export function nameOrId(displayName: string | null | undefined, username: string | null | undefined, id: string): string {
  return displayName || username || (/^DELETED(-|$)/.test(id) ? 'Deleted account' : id);
}
