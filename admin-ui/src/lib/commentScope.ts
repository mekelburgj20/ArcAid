/**
 * C3 - a room game page's tips and comments come from two places: the room's
 * own (`room`; `shared` when it is also on the Global page) and the Global
 * page's (`global`: written there, or shared from another room). The server
 * lists each tip once (`GET /api/rooms/:roomId/games/:name/comments?scope=both`);
 * the page filters that list here.
 */

export type CommentOrigin = 'room' | 'shared' | 'global';
export type CommentScope = 'both' | 'room' | 'global';

export const COMMENT_SCOPES: Array<{ id: CommentScope; label: string }> = [
  { id: 'both', label: 'Both' },
  { id: 'room', label: 'This room' },
  { id: 'global', label: 'Global' },
];

/** This room: what was written here, shared or not. Global: what the Global page shows. */
export function inCommentScope(origin: CommentOrigin | undefined, scope: CommentScope): boolean {
  const o = origin ?? 'room';
  if (scope === 'room') return o !== 'global';
  if (scope === 'global') return o !== 'room';
  return true;
}

/** A room row and a Global row may share an id: the list key says which store. */
export function commentKey(c: { id: number; origin?: CommentOrigin }): string {
  return `${c.origin === 'global' ? 'global' : 'room'}-${c.id}`;
}

/** The tag a room page shows on a tip (room tips are plain). */
export function roomOriginText(origin: CommentOrigin | undefined): string | null {
  if (origin === 'shared') return 'Shared';
  if (origin === 'global') return 'From the Global page';
  return null;
}
