import { getCardCategoryLabel, UNSPECIFIED_CATEGORY } from '../lib/scoreProvenance';

/**
 * One board per fidelity category (v2.63.0, ADR 0016), on the Global game page
 * and the Stats tab's My rooms and Global (B40).
 *
 * Cards for different categories share a page, but their SCORES must not share
 * a table: a VPX run and a Pinball FX run are not the same contest. There is
 * deliberately NO "All" tab: the rows are a RANKED board with ranks 1..n, and a
 * rank across mixed engines means nothing at all.
 */
export default function BoardCategoryTabs({ categories, active, onSelect }: {
  categories: ReadonlyArray<{ category: string; score_count: number }>;
  active: string | null;
  onSelect: (category: string) => void;
}) {
  if (categories.length > 1) {
    return (
      <div className="flex flex-wrap gap-1.5 mb-3">
        {categories.map(({ category, score_count }) => {
          const label = getCardCategoryLabel(category) ?? category;
          const isActive = category === active;
          return (
            <button
              key={category}
              type="button"
              onClick={() => onSelect(category)}
              aria-pressed={isActive}
              /* The unspecified bucket is a real board, not a footnote — it is
                 the majority of production scores — but its title says why it
                 has no fidelity band rather than implying one. */
              title={category === UNSPECIFIED_CATEGORY
                ? "These scores don't say which game engine produced them, so they can't be compared with the rest."
                : `${label} scores — ${score_count} on this board.`}
              className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
            >
              <span className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                isActive
                  ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                  : 'border-border text-muted hover:text-primary hover:border-border/80'
              }`}>
                {label}
              </span>
            </button>
          );
        })}
      </div>
    );
  }
  /* Exactly one board. No selector to offer, but the board still gets named —
     otherwise a single-category game would be the only place on the site where
     a leaderboard doesn't say what it ranks. */
  return active ? (
    <div className="mb-3 text-xs text-muted" data-testid="single-category-label">
      {getCardCategoryLabel(active) ?? active} scores
    </div>
  ) : null;
}
