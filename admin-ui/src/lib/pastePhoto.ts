/**
 * B19 - a photo from the clipboard, in two ways.
 *
 *  - `readPhotoFromClipboard()`, behind a "Paste a photo" button: the only way
 *    on a phone, where there is no Ctrl+V. The browser may ask the player
 *    first (iPhone shows its own small Paste button).
 *  - `onPhotoPaste(handler)`, Ctrl+V anywhere on the page: only when an image
 *    is on the clipboard and no text field has focus, so pasting text into a
 *    box is never touched. Handlers stack: the newest one mounted (an open
 *    submission sheet) takes the photo before the page under it.
 */

export type ClipboardPhoto =
    | { ok: true; file: File }
    | { ok: false; message: string };

export const CLIPBOARD_REFUSED =
    "Arcaid isn't allowed to read your clipboard. Allow it when the browser asks, or choose the photo instead.";
export const CLIPBOARD_NO_IMAGE =
    'There is no photo on your clipboard. Copy the photo first, then paste it here.';
export const CLIPBOARD_UNSUPPORTED =
    "This browser can't paste a photo with a button. Choose the photo instead.";

/** Can a button read the clipboard here? (Needs https and a browser that has it.) */
export function canPasteWithButton(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function';
}

function imageFile(blob: Blob, type: string): File {
    return new File([blob], `pasted-photo.${type.split('/')[1]?.split('+')[0] || 'png'}`, { type });
}

export async function readPhotoFromClipboard(): Promise<ClipboardPhoto> {
    if (!canPasteWithButton()) return { ok: false, message: CLIPBOARD_UNSUPPORTED };
    let items: ClipboardItem[];
    try {
        items = await navigator.clipboard.read();
    } catch (err) {
        // NotAllowedError = the player or the browser said no; anything else is
        // a clipboard holding nothing a page may read (an empty one included).
        const refused = (err as { name?: string } | null)?.name === 'NotAllowedError';
        return { ok: false, message: refused ? CLIPBOARD_REFUSED : CLIPBOARD_NO_IMAGE };
    }
    for (const item of items) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (!type) continue;
        try {
            const blob = await item.getType(type);
            if (blob.size > 0) return { ok: true, file: imageFile(blob, type) };
        } catch { /* try the next item */ }
    }
    return { ok: false, message: CLIPBOARD_NO_IMAGE };
}

const NOT_TEXT_INPUTS = new Set([
    'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

/** Is the player typing somewhere a paste belongs to? */
function isTextField(el: Element | null): boolean {
    if (!el) return false;
    if (el instanceof HTMLInputElement) return !NOT_TEXT_INPUTS.has(el.type);
    if (el instanceof HTMLTextAreaElement) return true;
    return el instanceof HTMLElement && (el.isContentEditable || el.getAttribute('contenteditable') === 'true');
}

function pastedImage(data: DataTransfer | null): File | null {
    if (!data) return null;
    const files = Array.from(data.files ?? []);
    const direct = files.find(f => f.type.startsWith('image/') && f.size > 0);
    if (direct) return direct;
    for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
        const file = item.getAsFile();
        if (file && file.size > 0) return file;
    }
    return null;
}

/** Returns false to leave this paste alone (it is then nobody's: nothing below is asked). */
export type PhotoPasteHandler = (file: File) => boolean | void;

const handlers: PhotoPasteHandler[] = [];

function handlePaste(event: ClipboardEvent): void {
    if (event.defaultPrevented || handlers.length === 0) return;
    if (isTextField(document.activeElement)) return;
    const file = pastedImage(event.clipboardData);
    if (!file) return;
    if (handlers[handlers.length - 1]!(file) !== false) event.preventDefault();
}

/** Takes a pasted photo until the returned function is called. */
export function onPhotoPaste(handler: PhotoPasteHandler): () => void {
    if (handlers.length === 0) document.addEventListener('paste', handlePaste);
    handlers.push(handler);
    return () => {
        const at = handlers.lastIndexOf(handler);
        if (at >= 0) handlers.splice(at, 1);
        if (handlers.length === 0) document.removeEventListener('paste', handlePaste);
    };
}
