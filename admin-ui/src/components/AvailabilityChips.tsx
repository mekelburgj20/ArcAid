import { AVAILABILITY_FACTS, atgamesVariantsForFeatures, factsForFeatures } from '../lib/availabilityFacts';

/**
 * Availability facts (C2.3) as chips: VPX Standalone, AtGames, VR, BAM.
 *
 * Pass the row's raw `features` list (the catalogue rows) OR the facts the
 * server already derived (`facts`, the room Game Library). Either way the facts
 * come from `lib/availabilityFacts.ts`, the twin of `src/utils/availabilityFacts.ts`:
 * one definition of which stored token makes which fact true.
 *
 * These are a different family from the engine chips (`PlatformChips`, cyan):
 * an engine says what a table was authored FOR, a fact says where it is
 * available. Purple here, 12 px (`text-xs`), the contrast-safe `chip-*` text
 * colour, and they wrap rather than clip.
 */
export default function AvailabilityChips({
  features,
  facts,
  variants,
}: {
  features?: string[];
  facts?: string[];
  /** AtGames cabinet variants ("4K", "HD"); derived from `features` when omitted. */
  variants?: string[];
}) {
  const ids = facts ?? factsForFeatures(features);
  if (ids.length === 0) return null;
  const cabinets = variants ?? atgamesVariantsForFeatures(features);
  return (
    <div className="flex gap-1 flex-wrap" data-testid="availability-chips">
      {AVAILABILITY_FACTS.filter(f => ids.includes(f.id)).map(f => {
        const extra = f.id === 'atgames' && cabinets.length > 0 ? ` (${cabinets.join(', ')})` : '';
        return (
          <span
            key={f.id}
            title={f.detail + extra}
            className="text-xs px-1.5 py-0.5 rounded border bg-neon-purple/10 text-chip-purple border-neon-purple/30"
          >
            {f.label}
          </span>
        );
      })}
    </div>
  );
}
