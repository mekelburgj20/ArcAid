/**
 * Midnight Madness in words (W123; castcade `docs/arcaid-side-changes.md` §25).
 *
 * The server decides (`src/utils/midnightRule.ts`); this only says it. Every
 * word here is a fact about the game, never an accusation, and none of it is
 * the Sanctioned verdict: the chip is drawn beside the verdict's, never
 * instead of it, and changes no rank.
 */

/** How a midnight game is known: the machine counted the mode in it, or the device's clock put midnight inside it. */
export type MidnightBy = 'counted' | 'clock';

/** `GET .../integrity`'s `midnights`: `score_history.id` -> how it is known. Only midnight games are in it. */
export type MidnightMap = Record<string, { by: MidnightBy }>;

/** The rule's answer for a game of one of its six titles. */
export type MidnightResult = MidnightBy | 'cleared' | 'not_counted' | 'outside' | 'not_checked';

export interface MidnightLabelSpec {
  label: string;
  title: string;
}

const LABEL: Record<MidnightBy, MidnightLabelSpec> = {
  counted: {
    label: 'Midnight Madness',
    title: "The machine's own counter of Midnight Madness went up during this game.",
  },
  clock: {
    label: 'In play at midnight',
    title: "By the device's own clock, midnight fell between this game's reported start and end. Midnight Madness can start then. (In Castcade's basic mode the reported start is not the game's own: it can be when the table was opened.)",
  },
};

export function isMidnightBy(value: unknown): value is MidnightBy {
  return value === 'counted' || value === 'clock';
}

/** The chip for a game known to be a midnight game, or `null`: never a chip that says it was not one. */
export function midnightLabel(by: unknown): MidnightLabelSpec | null {
  return isMidnightBy(by) ? LABEL[by] : null;
}

/** The chip for a board row. A row on a board is a score that counts, and the chip says so. */
export function midnightLabelFor(
  midnights: MidnightMap | null | undefined,
  historyId: number | string | null | undefined,
): MidnightLabelSpec | null {
  if (!midnights || historyId == null) return null;
  const spec = midnightLabel(midnights[String(historyId)]?.by);
  return spec && { label: spec.label, title: `${spec.title} The score still counts, and its rank is unchanged.` };
}

/** The result in the Integrity panel's details. */
export const MIDNIGHT_RESULT_TEXT: Record<MidnightResult, string> = {
  counted: 'A midnight game: the machine counted Midnight Madness in it.',
  clock: "A midnight game: it was in play at the device's midnight.",
  cleared: "Not a midnight game: it was in play at the device's midnight, but the machine's own counter did not go up.",
  not_counted: "Not a midnight game: the machine's own counter did not go up.",
  outside: "Not a midnight game: the device's midnight was not inside it.",
  not_checked: "Not checked: the device did not send enough to tell (its time zone, or a usable start and end).",
};

/** -480 -> "UTC-08:00", 345 -> "UTC+05:45", 0 -> "UTC+00:00". */
export function utcOffsetText(minutes: number): string {
  const abs = Math.abs(minutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `UTC${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** A device time as the device's own clock showed it; in UTC, and saying so, when its time zone is not known. */
export function deviceTimeText(epochSec: number, utcOffset: number | null): string {
  const date = new Date((epochSec + (utcOffset ?? 0) * 60) * 1000);
  if (Number.isNaN(date.getTime())) return 'not a usable time';
  const text = date.toISOString().slice(0, 19).replace('T', ' ');
  return utcOffset == null ? `${text} UTC` : text;
}

/** `midnight` as the device sent it: a part it did not know is absent. */
export type MidnightEvidence = {
  setting?: 'on' | 'off';
  adjustment?: string;
  ran?: boolean;
  ran_span?: boolean;
};

/** What the machine's own counter said. */
export function counterText(midnight: MidnightEvidence | null | undefined): string {
  if (midnight?.ran === true) return 'went up during this game';
  if (midnight?.ran === false) return 'did not go up during this game';
  if (midnight?.ran_span === true) return 'went up, but maybe in another game of the sitting (decides nothing)';
  return 'not reported';
}

/** The machine's adjustment that enables the mode. Shown only: it permits nothing. */
export function settingText(midnight: MidnightEvidence | null | undefined): string {
  if (!midnight?.setting) return 'not reported';
  return midnight.adjustment ? `${midnight.setting} (${midnight.adjustment})` : midnight.setting;
}
