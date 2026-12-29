import { parseServerDate } from './format';

/** A stored time as this device's own "YYYY-MM-DDTHH:mm", which `DateTimeField` edits. */
export function isoToLocalInput(iso: string | null | undefined): string {
    const d = parseServerDate(iso);
    if (!d) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The way back: what the field holds, as a UTC ISO time. Empty = null. */
export function localInputToIso(value: string): string | null {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
