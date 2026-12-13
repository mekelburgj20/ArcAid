/** A raw user id or synthetic identity: never drawn as a name (owner ruling 2026-10-18, B33). Mirrors `looksLikeUserId` in src/services/PlayerProfileResolver.ts. */
export function looksLikeUserId(value: string | null | undefined): boolean {
  const v = (value ?? '').trim();
  return /^\d{15,22}$/.test(v) || /^(iscored|atgames|anon|google|system|discord):/i.test(v);
}
