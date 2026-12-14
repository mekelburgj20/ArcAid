/**
 * The brightest grey (0 to 1) a picture may leave behind a card's text: what
 * every ink on such a card can take at 4.5:1, in every theme
 * (`themeContrast.test.ts` checks it).
 */
export const PICTURE_CEILING = 0.245;

/** More than half would turn the brightest areas darker than the middle ones. */
const MAX_SHADE = 0.5;

/**
 * How far to hold down the bright areas (`shade`) and how dark a scrim to lay
 * over everything, so that plain white comes through at no more than the
 * ceiling. The scrim only grows once the shade is not enough.
 */
export function pictureTone(panel: number, minScrim: number): { shade: number; scrim: number } {
  const open = 1 - Math.min(1, Math.max(0, panel));
  const through = (1 - minScrim) * open;
  if (through <= PICTURE_CEILING) return { shade: 0, scrim: minScrim };
  const shade = Math.min(MAX_SHADE, 1 - PICTURE_CEILING / through);
  return { shade, scrim: Math.max(minScrim, 1 - PICTURE_CEILING / (open * (1 - shade))) };
}
