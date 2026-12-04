/**
 * B38 (v2.304.3) — the room choices of the Global game page's board filter
 * (`/games/:id`, "All rooms (global)" and one entry per room).
 *
 * The list used to be `GET /api/rooms` alone, which holds LISTED rooms only.
 * A room page links here with `?from=<its slug>`, and the page then filtered
 * the board to that room; for an unlisted room (Mox's Game Room) no option
 * matched, so the select showed its first option, "All rooms (global)", over
 * a board of one room's scores. Two rules keep that from coming back:
 *
 * - the page opens on All rooms whatever `?from=` says (`?from=` is for the
 *   Back link and Submit; a room filter is only ever `?room=<slug>`), and
 * - every room the board can be filtered to is in this list: the viewer's
 *   own rooms (unlisted and approval rooms included), the room they came
 *   from, then the listed rooms.
 */

export interface ScopeRoom {
  id: string;
  slug: string;
  name: string;
}

export interface ScopeRoomOptions {
  /** Rooms the viewer belongs to, in the order the server gave them. */
  yours: ScopeRoom[];
  /** The room the viewer came from when it is not theirs, then listed rooms. */
  others: ScopeRoom[];
}

export function scopeRoomOptions(input: {
  myRooms: Array<{ roomId: string; slug: string; name: string }>;
  fromRoom: ScopeRoom | null;
  listedRooms: ScopeRoom[];
}): ScopeRoomOptions {
  const seen = new Set<string>();
  const take = (room: ScopeRoom | null | undefined): ScopeRoom | null => {
    // An optimistic join row carries no slug or name yet; it cannot be named.
    if (!room || !room.id || !room.slug || !room.name || seen.has(room.id)) return null;
    seen.add(room.id);
    return { id: room.id, slug: room.slug, name: room.name };
  };
  const yours = input.myRooms
    .map(r => take({ id: r.roomId, slug: r.slug, name: r.name }))
    .filter((r): r is ScopeRoom => r !== null);
  const others = [take(input.fromRoom), ...input.listedRooms.map(take)]
    .filter((r): r is ScopeRoom => r !== null);
  return { yours, others };
}

/** The room a `?room=<slug>` names, matched without case (public slugs are). */
export function findScopeRoom(options: ScopeRoomOptions, slug: string): ScopeRoom | null {
  const want = slug.toLowerCase();
  return [...options.yours, ...options.others].find(r => r.slug.toLowerCase() === want) ?? null;
}

/** The room with this id, for the select's change handler. */
export function scopeRoomById(options: ScopeRoomOptions, id: string): ScopeRoom | null {
  return [...options.yours, ...options.others].find(r => r.id === id) ?? null;
}
