/**
 * Connected accounts show a name for a link, never its provider id (owner
 * ruling 2026-10-18; B34). The link row stores no email or name, so the label
 * is the provider plus the date it was linked. Unlink still keys on the id.
 */
export function linkLabel(provider: string, createdAt: string | null | undefined): string {
  const t = createdAt ? Date.parse(createdAt.includes('T') ? createdAt : createdAt.replace(' ', 'T') + 'Z') : NaN;
  return Number.isNaN(t) ? provider : `${provider}, linked ${new Date(t).toLocaleDateString()}`;
}
