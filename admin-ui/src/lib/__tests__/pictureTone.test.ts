import { describe, it, expect } from 'vitest';
import { PICTURE_CEILING, pictureTone } from '../pictureTone';

/** What CardPicture's layers leave of a grey `v` under a text panel. */
const seen = (v: number, panel: number, minScrim: number) => {
  const { shade, scrim } = pictureTone(panel, minScrim);
  return v * (1 - shade * v) * (1 - scrim) * (1 - panel);
};

describe('pictureTone', () => {
  it.each([[0, 0.5], [0, 0.3], [0.2, 0.3], [0.6, 0.3], [1, 0.3]])('keeps plain white under the ceiling (panel %s, scrim %s)', (panel, minScrim) => {
    expect(seen(1, panel, minScrim)).toBeLessThanOrEqual(PICTURE_CEILING + 1e-9);
  });

  it('never turns a brighter area darker than a duller one', () => {
    for (const panel of [0, 0.2, 0.6]) {
      for (let v = 0.05; v <= 1; v += 0.05) expect(seen(v, panel, 0.3)).toBeGreaterThan(seen(v - 0.05, panel, 0.3));
    }
  });

  it('leaves the picture alone where the panel already does the work', () => {
    expect(pictureTone(0.8, 0.3)).toEqual({ shade: 0, scrim: 0.3 });
    // The default 60% panel: the bright areas only, and the scrim stays.
    expect(pictureTone(0.6, 0.3).scrim).toBeCloseTo(0.3);
    expect(pictureTone(0.6, 0.3).shade).toBeLessThan(0.15);
  });
});
