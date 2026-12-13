/**
 * Every fitted piece of a cabinet picture (a title, a label, the DMD footer)
 * registers its fit here, so the page can run them all once more when the
 * kit's stylesheets, the fonts and the images are in, just before it says the
 * picture is ready (W145).
 *
 * A piece's own fit at mount and on `document.fonts.ready` is not enough: when
 * the site's Google Fonts request fails, that promise is already settled while
 * the kit's sizes are still loading, so the title was measured at the
 * browser's default size, judged to fit, and left at full size on one line.
 */
const fitters = new Set<() => void>();

/** Register a fit; the returned function removes it. */
export function registerFit(fit: () => void): () => void {
    fitters.add(fit);
    return () => { fitters.delete(fit); };
}

/** Fit every registered piece again, on the layout as it is now. */
export function refitAll(): void {
    for (const fit of Array.from(fitters)) {
        try { fit(); } catch { /* one piece that cannot be measured never stops the picture */ }
    }
}
