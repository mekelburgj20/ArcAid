import { getDatabase } from '../database/database.js';
import { tournamentUrlSlug } from '../utils/tournamentSlug.js';

/**
 * Readable event links (B36, owner 2026-12-01): `/:slug/events/last_call_congo`.
 *
 * A slug is DERIVED from the event's name (`tournamentUrlSlug`, the Picks
 * page's transform), never stored. Within one room:
 *
 *   - the first event created with a name gets the plain slug;
 *   - a later one with the same name adds the first 4 characters of its id
 *     (`friday_flip_7bf7`). Not a number: numbers would shift when an event is
 *     deleted, and a shared link would open a different event;
 *   - a name with no letters or digits keeps the event id.
 *
 * The id itself, and any event's "name + id" form, always resolve, so a link
 * that was shared before this (or before an older namesake was deleted) still
 * opens its own event. Renaming an event does retire its old name link.
 */
interface EventNameRow {
    id: string;
    name: string;
}

function longSlug(base: string, id: string): string {
    return `${base}_${id.replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase()}`;
}

/** `event id -> slug` for one room's events, given in creation order. */
export function buildEventSlugs(events: ReadonlyArray<EventNameRow>): Map<string, string> {
    const out = new Map<string, string>();
    const taken = new Set<string>();
    for (const event of events) {
        const base = tournamentUrlSlug(event.name);
        const slug = !base ? event.id
            : !taken.has(base) ? base
            : !taken.has(longSlug(base, event.id)) ? longSlug(base, event.id)
            : event.id;
        taken.add(slug);
        out.set(event.id, slug);
    }
    return out;
}

export class EventSlugService {
    private static async eventsInRoom(gameRoomId: string): Promise<EventNameRow[]> {
        const db = await getDatabase();
        return db.all<EventNameRow[]>(
            `SELECT id, name FROM tournaments
              WHERE game_room_id = ? AND format = 'event'
              ORDER BY created_at ASC, rowid ASC`,
            gameRoomId,
        );
    }

    /** `event id -> slug` for every event in the room. */
    static async forRoom(gameRoomId: string): Promise<Map<string, string>> {
        return buildEventSlugs(await EventSlugService.eventsInRoom(gameRoomId));
    }

    /** The event id a link names (an id or a slug), or null when this room has no such event. */
    static async resolve(gameRoomId: string, ref: string): Promise<string | null> {
        const events = await EventSlugService.eventsInRoom(gameRoomId);
        if (events.some(e => e.id === ref)) return ref;
        const wanted = tournamentUrlSlug(ref);
        if (!wanted) return null;
        for (const [id, slug] of buildEventSlugs(events)) {
            if (slug === wanted) return id;
        }
        // The "name + id" form of an event that now holds the plain name.
        const long = events.filter(e => {
            const base = tournamentUrlSlug(e.name);
            return !!base && longSlug(base, e.id) === wanted;
        });
        return long.length === 1 ? long[0]!.id : null;
    }
}
