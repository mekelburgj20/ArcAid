/**
 * The time left on a pick turn, in plain words (A51.3). `pick_deadline` comes
 * from `/pick-status`; with no deadline the page says nothing about time.
 *
 * Returns the span alone ("38 minutes"), so a caller can write either
 * "38 minutes left" or "You have 38 minutes to choose", or null.
 */
export function pickTimeSpan(deadlineIso: string | null | undefined, now: number): string | null {
  if (!deadlineIso) return null;
  const at = Date.parse(deadlineIso);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor((at - now) / 60000);
  if (minutes < 1) return 'less than a minute';
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest > 0 && hours < 10 ? `${plural(hours, 'hour')} ${plural(rest, 'minute')}` : plural(hours, 'hour');
  }
  return plural(Math.floor(hours / 24), 'day');
}

/** "38 minutes left", or null when there is no deadline. */
export function pickTimeLeft(deadlineIso: string | null | undefined, now: number): string | null {
  const span = pickTimeSpan(deadlineIso, now);
  return span ? `${span} left` : null;
}
