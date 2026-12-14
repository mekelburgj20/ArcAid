import type { CSSProperties } from 'react';
import { pictureTone } from '../../lib/pictureTone';

/**
 * A picture behind a card's text, under a black scrim. The middle layer is the
 * same picture as its own grey negative, multiplied in: it holds down the
 * bright areas by up to half and leaves the dark ones, so a white picture stays
 * readable without dimming every other one.
 */
export default function CardPicture({ picture, panel = 0, minScrim }: {
  /** The `background-*` properties that paint it. */
  picture: CSSProperties;
  /** Opacity of the black panel that lies between the picture and the text, 0 to 1. */
  panel?: number;
  minScrim: number;
}) {
  const { shade, scrim } = pictureTone(panel, minScrim);
  return (
    <div className="absolute inset-0 z-0 isolate" aria-hidden="true" data-testid="card-picture">
      <div className="absolute inset-0" style={picture} />
      {shade > 0 && <div className="absolute inset-0 mix-blend-multiply" style={{ ...picture, filter: 'grayscale(1) invert(1)', opacity: shade }} />}
      <div className="absolute inset-0 bg-black" style={{ opacity: scrim }} />
    </div>
  );
}
