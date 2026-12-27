import type { ButtonHTMLAttributes } from 'react';

/**
 * The on/off switch (G22), one part for what the admin pages each drew by hand.
 *
 * A real `role="switch"`, so a screen reader says its name and whether it is
 * on; `label` is that name (the text of the row it sits in). The track is
 * 48 x 24 px; on a touch screen (`pointer-coarse`) the button around it is
 * 44 px tall. Drawn with site tokens only, so it takes the page's theme.
 *
 * `onChange` gets the new state. `type="button"`, so it never submits a form.
 */
type SwitchProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'onClick' | 'role' | 'type' | 'aria-label' | 'aria-checked' | 'children'> & {
    checked: boolean;
    onChange: (next: boolean) => void;
    /** What it turns on, for a screen reader. */
    label: string;
};

export default function Switch({ checked, onChange, label, className = '', ...rest }: SwitchProps) {
    return (
        <button
            {...rest}
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            onClick={() => onChange(!checked)}
            className={`part-focus relative shrink-0 inline-flex items-center rounded-full border-none bg-transparent cursor-pointer disabled:cursor-not-allowed pointer-coarse:min-h-11 ${className}`.trim()}
        >
            <span className={`relative block w-12 h-6 rounded-full transition-colors ${checked ? 'bg-neon-cyan' : 'bg-raised border border-border'}`}>
                <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-primary transition-transform ${checked ? 'translate-x-6' : ''}`} />
            </span>
        </button>
    );
}
