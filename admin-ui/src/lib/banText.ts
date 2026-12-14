/** What the two ban forms say about a banned player's scores and comments, and the toast when a ban is lifted. */
export const BAN_HIDE_TEXT = 'Hidden until the ban ends, then shown again by themselves, whether it runs out or you lift it.';
export const BAN_DELETE_TEXT = 'Removed for good. They do not come back when the ban ends.';

export interface LiftResult { restoredCount: number; stillHiddenCount?: number }

export function banLiftedText(r: LiftResult): string {
  const back = r.restoredCount > 0 ? ' Their hidden scores and comments are shown again.' : '';
  const held = !r.stillHiddenCount ? ''
    : r.restoredCount > 0 ? ' Some stay hidden because another ban is still active.'
      : ' Their scores and comments stay hidden because another ban is still active.';
  return `Ban lifted.${back}${held}`;
}
