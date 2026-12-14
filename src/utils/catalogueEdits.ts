/**
 * C20.2.2: which fields of a catalogue game a super admin set by hand
 * (Super Admin -> Global Catalogue -> Edit), so no import writes over them.
 *
 * `global_games.field_sources` already names who last wrote each field. An
 * edit on that page stamps `super_admin`, and every import path leaves a field
 * with that stamp alone. It is NOT `manual`: that label also sits on rows a
 * room typed in (whose maker and year VPS should still fill in and correct)
 * and on fields old importers wrote before they said who they were (C23.2).
 *
 * `let imports set it again` removes the stamp (`releaseFields`).
 */

export const SUPER_ADMIN_EDIT = 'super_admin';

/** Keys of `field_sources` the edit page writes. `artwork` is the picture. */
export const EDITABLE_FIELDS = ['name', 'manufacturer', 'year', 'type', 'platforms', 'artwork'] as const;
export type EditableField = typeof EDITABLE_FIELDS[number];

/** The ones an import may be given back. Imports never write a name or a type. */
export const RELEASABLE_FIELDS = ['manufacturer', 'year', 'platforms', 'artwork'] as const;
export type ReleasableField = typeof RELEASABLE_FIELDS[number];

function stamps(json: string | null | undefined): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(json || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/** The fields of a row a super admin set. Pure; an unreadable value is none. */
export function editedFields(fieldSources: string | null | undefined): Set<EditableField> {
    const s = stamps(fieldSources);
    return new Set(EDITABLE_FIELDS.filter(f => s[f] === SUPER_ADMIN_EDIT));
}

/** `field_sources` without the edit stamp on `fields`: the next import may write them. */
export function releaseFields(fieldSources: string | null | undefined, fields: readonly ReleasableField[]): string {
    const s = { ...stamps(fieldSources) };
    for (const f of fields) if (s[f] === SUPER_ADMIN_EDIT) delete s[f];
    return JSON.stringify(s);
}

/** SQL condition: the picture of `global_games` row was not set by a super admin. */
export const ARTWORK_NOT_EDITED_SQL =
    `COALESCE(json_extract(COALESCE(field_sources, '{}'), '$.artwork'), '') <> '${SUPER_ADMIN_EDIT}'`;
