/** Ids a score row can carry that are nobody's account. */
const NOT_ACCOUNTS = new Set(['', 'ANON', 'COMMUNITY', 'SYSTEM', 'DELETED']);

/**
 * Whether a row belongs to an account that can be followed. A name nobody has
 * linked has only an `iscored:` key, however real its name looks.
 */
export function isFollowable(userId: string | null | undefined, playerKey?: string | null): userId is string {
  if (!userId || NOT_ACCOUNTS.has(userId.toUpperCase())) return false;
  const synthetic = /^(iscored|atgames|anon|system)[:-]/i;
  return !synthetic.test(userId) && !(playerKey && synthetic.test(playerKey));
}
