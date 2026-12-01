/** Where the page's content sits: its column's width in px, or `cards` for the Scores page, whose cards cover the stripes. */
export type TigerColumn = number | 'cards';

/** The content width most room and admin pages use (`RESULTS_PAGE` in pageLayout.ts, less its padding). */
export const TIGER_WIDE_COLUMN = 1568;

/** The content column of a room's public page, from its path (`/:slug/...`). */
export function tigerColumnFor(pathname: string): TigerColumn {
  const page = pathname.split('/').filter(Boolean).slice(1).join('/');
  if (page === '') return 'cards';
  if (page === 'lobby') return 768;
  if (page === 'members') return 1024;
  return TIGER_WIDE_COLUMN;
}
