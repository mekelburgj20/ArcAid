import type { CSSProperties } from 'react';
import { Plus, Minus, ChevronRight } from 'lucide-react';
import { QUICK_VIEW_HINT } from '../../lib/scoreGesture';

/**
 * G22 — the +, - or chevron at the end of a card's score row, as a real
 * button. It does what a press on the row does (`lib/scoreGesture.ts`): + shows
 * the player's other scores, the chevron opens the game's details, and - hides
 * the scores again. The row keeps its own click; this makes the action
 * reachable from the keyboard and gives a thumb a 44 px target on a touch
 * screen (`sb-hit sb-hit--end`, index.css) while the card draws the same bare
 * glyph it always did.
 *
 * Used by the rows whose body is a plain `<div onClick>` (Banner, Minimal,
 * Arcade and the two podiums). ScoreList's rows are buttons themselves, so they
 * keep the glyph as decoration and only their - is a button.
 */
export default function RowToggle({
  canExpand, isExpanded, showHint, onToggle, onOpen, size,
  idleClassName = '', idleStyle, openClassName = '', openStyle,
}: {
  canExpand: boolean;
  isExpanded: boolean;
  /** The row's press opens the game's details (`opensQuickView`). */
  showHint: boolean;
  onToggle: () => void;
  onOpen?: () => void;
  size: number;
  /** Colour of the + and the chevron. */
  idleClassName?: string;
  idleStyle?: CSSProperties;
  /** Colour of the -. */
  openClassName?: string;
  openStyle?: CSSProperties;
}) {
  const base = 'sb-hit sb-hit--end shrink-0 inline-flex items-center justify-center p-1 -m-1 border-0 bg-transparent cursor-pointer active:opacity-60';
  if (canExpand && isExpanded) {
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className={`${base} ${openClassName}`}
        style={openStyle}
        aria-label="Hide score history"
        title="Hide score history"
      >
        <Minus size={size} aria-hidden="true" />
      </button>
    );
  }
  if (canExpand) {
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className={`${base} ${idleClassName}`}
        style={idleStyle}
        aria-label="Show score history"
        aria-expanded={false}
        title="Show score history"
      >
        <Plus size={size} aria-hidden="true" />
      </button>
    );
  }
  if (showHint && onOpen) {
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onOpen(); }}
        className={`${base} ${idleClassName}`}
        style={idleStyle}
        aria-label={QUICK_VIEW_HINT}
        title={QUICK_VIEW_HINT}
      >
        <ChevronRight size={size} aria-hidden="true" />
      </button>
    );
  }
  return null;
}
