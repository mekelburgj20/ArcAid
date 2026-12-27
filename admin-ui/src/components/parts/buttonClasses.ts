/**
 * The shared button's classes (G21), in their own file so a control that must
 * stay its own element (the `ShareButton` in a dialog's actions, G23c) can wear
 * exactly what `Button` and `ButtonLink` wear. `Button.tsx` documents the
 * variants and sizes.
 *
 * G22: a press shows (`pressed:`, a variant in `index.css`: held down and not
 * disabled, or `data-show-pressed` for the style guide's sample): the button
 * sinks 1 px, its edge firms up and its fill deepens from 10 to 15 % (a touch
 * screen has no hover to show it; 20 %, the hover's fill, takes Nordic's lead
 * and danger text to 4.1:1, 15 % keeps every theme at 4.6:1 or more). On a
 * touch screen (`pointer-coarse`) every size is at least 44 px tall; a mouse
 * sees the same button as before.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger';
export type ButtonSize = 'md' | 'sm' | 'xs';

const BASE = 'part-focus inline-flex items-center justify-center gap-1.5 rounded border font-medium cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed pressed:translate-y-px pointer-coarse:min-h-11';

const SIZES: Record<ButtonSize, string> = {
    md: 'px-4 py-1.5 text-sm',
    sm: 'px-3 py-1.5 text-xs',
    xs: 'px-2 py-1 text-xs',
};

const VARIANTS: Record<ButtonVariant, string> = {
    primary: 'border-lead/40 bg-lead/10 ink-lead hover:bg-lead/20 pressed:bg-lead/15 pressed:border-lead/70',
    secondary: 'border-border bg-transparent text-muted hover:text-primary hover:border-muted pressed:bg-muted/15 pressed:text-primary pressed:border-muted',
    danger: 'border-neon-coral/40 bg-neon-coral/10 ink-danger hover:bg-neon-coral/20 pressed:bg-neon-coral/15 pressed:border-neon-coral/70',
};

/** The classes of a `Button` of this variant and size (without the caller's own). */
export function buttonClasses(variant: ButtonVariant = 'primary', size: ButtonSize = 'md'): string {
    return `${BASE} ${SIZES[size]} ${VARIANTS[variant]}`;
}
