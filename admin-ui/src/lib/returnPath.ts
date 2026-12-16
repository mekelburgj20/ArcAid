/**
 * Where a login may send the player back to: a page of this site, or nothing.
 *
 * The path is built from the address the player is on, and an address like
 * `https://arcaid.app//evil.example` has the path `//evil.example`, which a
 * browser reads as another site. So a path is resolved as the browser would
 * and refused when it leaves this origin, both when it is written (before the
 * login) and when it is read back (after it).
 */
export function safeReturnPath(path: string | null | undefined): string | null {
    if (!path || !path.startsWith('/')) return null;
    try {
        const url = new URL(path, window.location.origin);
        if (url.origin !== window.location.origin) return null;
        const clean = url.pathname + url.search + url.hash;
        // Resolving can produce one again: `/.//evil.example` becomes `//evil.example`.
        return clean.startsWith('//') ? null : clean;
    } catch {
        return null;
    }
}
