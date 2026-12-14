import { useState, type ReactNode } from 'react';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';

/**
 * A chip whose detail opens in the shared pop-up (W122).
 *
 * The chips on the game page (Flagged, Sanctioned, Quit on ball N, Launcher-
 * signed, Midnight, the witness marks) used to hold their detail in the HTML
 * `title` only, which a touch screen never shows: on a phone nobody could read
 * why a score was Flagged. Each chip with detail is now a real `<button>`: a
 * tap, Enter or Space opens the text in the Arcaid dialog, and keyboard focus
 * shows the global focus ring. The `title` stays for a mouse hover.
 *
 * The chip draws inside clickable rows, so the click stops here: the pop-up is
 * a React child of the chip, and a press inside it would otherwise bubble up
 * the React tree to the row (and open or close the player's history). The
 * dialog mounts only while open: a board has many chips and each part would
 * otherwise carry its own dialog.
 */
export default function ChipDetail({ className, testId, ariaLabel, heading, detail, label = 'Details', children }: {
    /** The chip's own classes (colour, size, padding): the look stays the caller's. */
    className: string;
    testId?: string;
    /** For a chip that is only an icon: what it says to a screen reader. */
    ariaLabel?: string;
    /** The pop-up's title: the chip's own words. */
    heading: string;
    /** The text to show; an array draws a list (the reasons for a flag). */
    detail: string | string[];
    /** The tracked-caps line above the title. */
    label?: string;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const lines = Array.isArray(detail) ? detail : [detail];
    const hover = lines.join('; ');
    return (
        <span className="inline-flex max-w-full" onClick={e => e.stopPropagation()}>
            <button
                type="button"
                className={`${className} cursor-pointer text-left hover:brightness-(--sb-chip-hover)`}
                data-testid={testId}
                aria-label={ariaLabel}
                title={hover}
                aria-haspopup="dialog"
                onClick={() => setOpen(true)}
            >
                {children}
            </button>
            {open && (
                <Dialog
                    open
                    onOpenChange={setOpen}
                    label={label}
                    title={heading}
                    footer={<Button variant="secondary" onClick={() => setOpen(false)}>Done</Button>}
                >
                    {lines.length > 1 ? (
                        <ul className="list-disc pl-5 space-y-1 text-sm text-muted" data-testid="chip-detail-list">
                            {lines.map((l, i) => <li key={i}>{l}</li>)}
                        </ul>
                    ) : (
                        <p className="text-sm text-muted" data-testid="chip-detail-text">{lines[0]}</p>
                    )}
                </Dialog>
            )}
        </span>
    );
}
