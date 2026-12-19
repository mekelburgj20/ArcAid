import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GlobalScoreboard from '../GlobalScoreboard';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ThemeProvider } from '../../components/ThemeProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';

// v2.50.0 (A2) — the rebuilt global-scoreboard card. These lock the four
// behaviours the redesign actually changed, all of which are easy to silently
// regress by "restoring" the old podium:
//   * rows are score-driven, never padded with `—` placeholders
//   * a scoreless game gets three claimable podium places (v2.67.0; it used
//     to get a single dashed "Claim 1st ->" box)
//   * the card renders at most CARD_ROWS (6) even though the API returns 10
//   * ranks 1-3 render lucide Medals wearing the A1 medal tokens
// Plus the two things that must NOT have been dropped in the rewrite: the
// Submit button still opens SubmissionSheet, and RoomTag (the cross-room
// provenance signal) still renders when origin_room_slug is set.

// The page opens a socket for the `score:new:global` toast; keep it inert
// under jsdom (same treatment as PublicLayout.test.tsx).
vi.mock('../../lib/websocket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(payload: object): string {
  return `${b64url({ alg: 'none' })}.${b64url(payload)}.sig`;
}

function signInAs(discordId: string, username = 'Tester') {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', fakeJwt({ discordId, username, avatar: null, exp }));
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username, avatar: null }));
}

interface ScoreOverrides {
  origin_room_slug?: string | null;
  origin_room_short_tag?: string | null;
}

function makeScore(n: number, overrides: ScoreOverrides = {}) {
  return {
    iscored_username: `player${n}`,
    display_name: null,
    score: 1_000_000 - n * 1000,
    avatar_hash: null,
    discord_user_id: `discord-${n}`,
    origin_room_slug: null,
    origin_room_logo_url: null,
    origin_room_short_tag: null,
    ...overrides,
  };
}

function makeGame(
  id: string,
  name: string,
  topScores: ReturnType<typeof makeScore>[],
  overrides: Record<string, unknown> = {},
) {
  return {
    global_game_id: id,
    name,
    display_name: null,
    manufacturer: 'Williams',
    year: 1997,
    type: 'pinball',
    image_url: null,
    local_image_path: null,
    wheel_image_path: null,
    platforms: JSON.stringify(['vpx']),
    score_count: topScores.length,
    top_score: topScores[0]?.score ?? null,
    last_submitted_at: null,
    avg_rating: 0,
    rating_count: 0,
    top_scores: topScores,
    ...overrides,
  };
}

function mockFetch(games: unknown[], myRooms?: unknown[]) {
  const fetchMock = vi.fn((url: string) => {
    if (myRooms && url.startsWith('/api/me/rooms')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(myRooms) });
    }
    if (url.startsWith('/api/global/scoreboard')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: games, total: games.length, hasMore: false }),
      });
    }
    if (url.startsWith('/api/rooms')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    }
    if (url.startsWith('/api/submit/platforms')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ platforms: ['vpx'], submittable: ['vpx'], tournamentRules: null }),
      });
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve(null) });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

// GlobalThemeToggle in the header calls useTheme(), which throws outside a
// provider; App.tsx supplies one in production.
function renderScoreboard() {
  return render(
    <MemoryRouter initialEntries={['/scoreboard']}>
      <ThemeProvider>
        <ViewerAuthProvider>
          <GlobalScoreboard />
        </ViewerAuthProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

/** The card element for a given game title — the <a> art block's parent. */
async function findCard(title: string): Promise<HTMLElement> {
  // v2.67.0 moved the title out of the art <a> into the card's own header row,
  // so the old `heading.closest('a').parentElement` walk stopped landing on the
  // card. The root carries a `data-testid`, which is the thing to ask for.
  const heading = await screen.findByText(title);
  const card = heading.closest('[data-testid="global-game-card"]');
  if (!card) throw new Error(`No card found for "${title}"`);
  return card as HTMLElement;
}

// G36 (v2.278.0): the page is always dark on the carpet (G35a's carpet was
// dark-only). Light / Dark still applies to <html>, so every other page follows
// it; this page's root re-scopes the default "Arcaid" palette over it.
describe('GlobalScoreboard is always dark (G36)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = '';
  });

  it.each(['dark', 'light'] as const)('with Appearance %s: the dark scope on the carpet, and the dark title and wordmark', async (appearance) => {
    localStorage.setItem('arcaid-appearance', appearance);
    mockFetch([]);
    const { getByTestId, container } = renderScoreboard();

    // The preference really is in force on the document.
    expect(document.documentElement.classList.contains('theme-light')).toBe(appearance === 'light');

    const root = getByTestId('global-scoreboard-root');
    expect(root).toHaveClass('sb-theme-scope', 'gs-carpet', 'gs-page');
    // No theme class beside the scope: it is the default "Arcaid" palette.
    expect([...root.classList].filter(c => c.startsWith('theme-'))).toEqual([]);

    const title = container.querySelector('.gs-title');
    expect(title).toHaveClass('gs-dark');
    expect(title).not.toHaveClass('gs-light');
    expect(screen.getByAltText('Arcaid')).toHaveAttribute('src', '/arcaid-logo-wide-v2.png');
  });
});

// G36: Top 6 / My Score and the sort are rail tabs (parts/Tabs.tsx), with the
// same values and the same handlers the pill buttons had.
describe('GlobalScoreboard rail tabs (G36)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = '';
  });

  const sortRequests = (fetchMock: ReturnType<typeof mockFetch>) => fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter(url => url.startsWith('/api/global/scoreboard?'))
    .map(url => new URLSearchParams(url.split('?')[1]).get('sort'));

  it('signed in: two labelled tab lists with the old values, Pinned first and Top 6 selected', async () => {
    signInAs('viewer-1');
    mockFetch([makeGame('g1', 'Medieval Madness', [makeScore(1)])]);
    renderScoreboard();
    await screen.findByText('Medieval Madness');

    const density = screen.getByRole('tablist', { name: 'Leaderboard density' });
    expect(within(density).getAllByRole('tab').map(t => t.textContent)).toEqual(['Top 6', 'My Score']);
    expect(within(density).getByRole('tab', { name: 'Top 6' })).toHaveAttribute('aria-selected', 'true');

    const sort = screen.getByRole('tablist', { name: 'Sort leaderboards' });
    expect(within(sort).getAllByRole('tab').map(t => t.textContent))
      .toEqual(['Pinned first', 'Popular', 'Recent activity', 'Top rated', 'Most scores', 'A–Z']);
    expect(within(sort).getByRole('tab', { name: 'Pinned first' })).toHaveAttribute('aria-selected', 'true');

    // Both lists control the board, which is labelled by each list's active tab.
    const panel = screen.getByRole('tabpanel');
    expect(within(sort).getByRole('tab', { name: 'Popular' })).toHaveAttribute('aria-controls', panel.id);
    expect(within(density).getByRole('tab', { name: 'Top 6' })).toHaveAttribute('aria-controls', panel.id);
    expect(panel.getAttribute('aria-labelledby')?.split(' ')).toEqual(['gs-board-tab-top6', 'gs-board-tab-pinned']);
  });

  it('signed out: the sort list only, without Pinned first', async () => {
    mockFetch([makeGame('g1', 'Medieval Madness', [makeScore(1)])]);
    renderScoreboard();
    await screen.findByText('Medieval Madness');

    expect(screen.queryByRole('tablist', { name: 'Leaderboard density' })).not.toBeInTheDocument();
    const sort = screen.getByRole('tablist', { name: 'Sort leaderboards' });
    expect(within(sort).getAllByRole('tab').map(t => t.textContent))
      .toEqual(['Popular', 'Recent activity', 'Top rated', 'Most scores', 'A–Z']);
    expect(within(sort).getByRole('tab', { name: 'Popular' })).toHaveAttribute('aria-selected', 'true');
  });

  it('choosing a sort tab, by click or by arrow key, asks for that sort', async () => {
    const fetchMock = mockFetch([makeGame('g1', 'Medieval Madness', [makeScore(1)])]);
    renderScoreboard();
    await screen.findByText('Medieval Madness');
    const sort = screen.getByRole('tablist', { name: 'Sort leaderboards' });

    fireEvent.click(within(sort).getByRole('tab', { name: 'Top rated' }));
    await waitFor(() => expect(sortRequests(fetchMock)).toContain('highest_rated'));
    expect(within(sort).getByRole('tab', { name: 'Top rated' })).toHaveAttribute('aria-selected', 'true');

    // The part's keyboard: Right moves focus AND selection to the next tab.
    fireEvent.keyDown(within(sort).getByRole('tab', { name: 'Top rated' }), { key: 'ArrowRight' });
    await waitFor(() => expect(sortRequests(fetchMock)).toContain('most_scores'));
    const mostScores = within(sort).getByRole('tab', { name: 'Most scores' });
    expect(mostScores).toHaveAttribute('aria-selected', 'true');
    expect(mostScores).toHaveFocus();
  });

  it('the category chips keep their pressed state and the room select its label', async () => {
    mockFetch([makeGame('g1', 'Medieval Madness', [makeScore(1)])]);
    renderScoreboard();
    await screen.findByText('Medieval Madness');
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Show scores from' })).toHaveValue('global');
    expect(screen.getByRole('combobox', { name: 'Search games' })).toBeInTheDocument();
  });
});

describe('GlobalScoreboard card (v2.50.0 A2)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = '';
  });

  it('a 1-score game renders exactly one row and no placeholder dashes', async () => {
    mockFetch([makeGame('g1', 'Solo Score Game', [makeScore(1)])]);

    renderScoreboard();

    const card = await findCard('Solo Score Game');
    // One row: the rank-1 medal, and nothing for ranks 2/3.
    expect(within(card).getByLabelText('1st place')).toBeInTheDocument();
    expect(within(card).queryByLabelText('2nd place')).not.toBeInTheDocument();
    expect(within(card).queryByLabelText('3rd place')).not.toBeInTheDocument();
    expect(within(card).getByText('player1')).toBeInTheDocument();
    // The old podium padded missing places with em-dashes; the rebuild must not.
    expect(within(card).queryByText('—')).not.toBeInTheDocument();
    // Footer count is singular for one score.
    expect(within(card).getByText('1 score')).toBeInTheDocument();
  });

  it('a 0-score game renders three empty podium places, each claimable', async () => {
    mockFetch([makeGame('g0', 'Untouched Game', [])]);

    renderScoreboard();

    const card = await findCard('Untouched Game');
    // v2.67.0 replaced the single dashed "Claim 1st ->" box with the podium
    // itself: the medals are drawn whether or not anyone holds them.
    for (const place of ['1st', '2nd', '3rd']) {
      expect(within(card).getByRole('button', { name: `Claim ${place} place` })).toBeInTheDocument();
    }
    expect(within(card).getAllByText('Claim this spot')).toHaveLength(3);
    // An empty place is NOT held by anybody: the "Nth place" label — which is
    // how every other test asserts "somebody is here" — must not appear.
    expect(within(card).queryByLabelText('1st place')).not.toBeInTheDocument();
    // The old podium padded missing places with em-dashes; this one does not.
    expect(within(card).queryByText('—')).not.toBeInTheDocument();
    expect(within(card).getByText('0 scores')).toBeInTheDocument();
  });

  it('a partially-filled podium keeps the taken places and offers the rest', async () => {
    mockFetch([makeGame('g1', 'Lonely Leader', [makeScore(1)])]);

    renderScoreboard();

    const card = await findCard('Lonely Leader');
    expect(within(card).getByLabelText('1st place')).toBeInTheDocument();
    expect(within(card).getByText('player1')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Claim 1st place' })).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Claim 2nd place' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Claim 3rd place' })).toBeInTheDocument();
  });

  it('a claim place opens the same submit flow the footer button does', async () => {
    signInAs('discord-me');
    mockFetch([makeGame('g0', 'Claimable Game', [])]);

    renderScoreboard();

    const card = await findCard('Claimable Game');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'Claim 1st place' }));

    await waitForRealDialog();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Claimable Game')).toBeInTheDocument();
  });

  it('renders at most 6 rows for a 10-score payload', async () => {
    const scores = Array.from({ length: 10 }, (_, i) => makeScore(i + 1));
    mockFetch([makeGame('g10', 'Deep Field Game', scores, { score_count: 10 })]);

    renderScoreboard();

    const card = await findCard('Deep Field Game');
    // Ranks 1-3 are medals; 4-6 are `#n` cells; 7+ must not render at all.
    expect(within(card).getByLabelText('1st place')).toBeInTheDocument();
    expect(within(card).getByText('#4')).toBeInTheDocument();
    expect(within(card).getByText('#6')).toBeInTheDocument();
    expect(within(card).queryByText('#7')).not.toBeInTheDocument();
    expect(within(card).getByText('player6')).toBeInTheDocument();
    expect(within(card).queryByText('player7')).not.toBeInTheDocument();
    expect(within(card).queryByText('player10')).not.toBeInTheDocument();
  });

  it('ranks 1-3 render medals wearing the A1 medal tokens', async () => {
    mockFetch([makeGame('g3', 'Podium Game', [makeScore(1), makeScore(2), makeScore(3)])]);

    renderScoreboard();

    const card = await findCard('Podium Game');
    // Gold reuses the (already theme-aware) amber; silver/bronze are the new
    // --color-medal-* tokens. Literal hex here would be the regression.
    expect(within(card).getByLabelText('1st place')).toHaveClass('text-neon-amber');
    expect(within(card).getByLabelText('2nd place')).toHaveClass('text-medal-silver');
    expect(within(card).getByLabelText('3rd place')).toHaveClass('text-medal-bronze');
    // Rank 4+ has no medal — it renders a plain `#n` cell.
    expect(within(card).queryByLabelText('4th place')).not.toBeInTheDocument();
  });

  it('the footer Submit button opens SubmissionSheet for a signed-in viewer', async () => {
    signInAs('discord-me');
    mockFetch([makeGame('g1', 'Submittable Game', [makeScore(1)])]);

    renderScoreboard();

    const card = await findCard('Submittable Game');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Exact name, not /Submit/: A4's pin hotspot is labelled "Pin {game}",
    // and this fixture's game is called "Submittable Game" — the loose regex
    // matched both buttons.
    fireEvent.click(within(card).getByRole('button', { name: 'Submit' }));

    await waitForRealDialog();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Submittable Game')).toBeInTheDocument();
  });

  it('renders RoomTag on a row whose score has an origin_room_slug', async () => {
    mockFetch([
      makeGame('g1', 'Provenance Game', [
        makeScore(1, { origin_room_slug: 'rtx_pinball', origin_room_short_tag: 'RTX' }),
        makeScore(2),
      ]),
    ]);

    renderScoreboard();

    const card = await findCard('Provenance Game');
    await waitFor(() => expect(within(card).getByLabelText('RTX')).toBeInTheDocument());
    // Only the row that carries provenance gets a tag — the second score has
    // origin_room_slug null, so exactly one tag renders on the whole card.
    expect(within(card).getAllByLabelText('RTX')).toHaveLength(1);
    const tagLinks = within(card).getAllByRole('link', { name: 'RTX' });
    expect(tagLinks).toHaveLength(1);
    expect(tagLinks[0]).toHaveAttribute('href', '/scoreboard?room=rtx_pinball');
  });
});

// Owner 2026-11-23: the Global Scoreboard is not cut off from the rooms. A
// signed-in viewer gets the room switcher in the header, with Global as the
// current place (RoomSwitcher has the menu's own tests).
describe('GlobalScoreboard header room switcher', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = '';
  });

  const myRoom = (roomId: string, name: string, slug: string, lastActivityAt: string | null) =>
    ({ roomId, name, slug, logoUrl: null, joinedAt: '2026-01-01 12:00:00', source: 'self_join', lastActivityAt });

  it('signed in: the switcher names Global, and its menu has Global first, then the viewer\'s rooms', async () => {
    signInAs('discord-me');
    mockFetch([makeGame('g1', 'Header Game', [makeScore(1)])], [
      myRoom('r1', 'RTX Pinball', 'rtx_pinball', '2026-11-01 10:00:00'),
      myRoom('r2', 'Flipper Cove', 'flipper_cove', '2026-11-18 10:00:00'),
    ]);

    renderScoreboard();
    await findCard('Header Game');

    // Desktop and phone each have one (CSS shows one per breakpoint; jsdom has no CSS).
    const triggers = await screen.findAllByRole('button', { name: 'Global Scoreboard, switch game room' });
    expect(triggers).toHaveLength(2);

    // Have the menu's chunk in hand first: the switcher forgets a press whose chunk takes more than five
    // seconds to arrive, and a loaded build server can take that long to transform it.
    await import('../../components/RoomSwitcherMenu');
    fireEvent.click(triggers[0]!);
    const menu = await screen.findByRole('menu', undefined, { timeout: 15000 });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Flipper Cove' })).toHaveAttribute('href', '/flipper_cove'));
    const rows = within(within(menu).getByRole('group')).getAllByRole('menuitem');
    expect(rows.map(r => r.querySelector('.arc-menu__name')!.textContent)).toEqual(['Global Scoreboard', 'Flipper Cove', 'RTX Pinball', 'Global Standings']);
    expect(rows[0]).toHaveAttribute('aria-current', 'page');
    expect(rows[0]).toHaveTextContent('You are here');
  }, 30000);

  it('signed out: no switcher, the header is as before', async () => {
    mockFetch([makeGame('g1', 'Header Game', [makeScore(1)])]);

    renderScoreboard();
    await findCard('Header Game');

    expect(screen.queryByRole('button', { name: /switch game room/ })).toBeNull();
    expect(screen.getAllByRole('img', { name: 'Arcaid' }).length).toBeGreaterThan(0);
  });
});
