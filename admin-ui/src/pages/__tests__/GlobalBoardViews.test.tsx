import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ViewerAuthContext } from '../../contexts/ViewerAuthContext';
import { ThemeProvider } from '../../components/ThemeProvider';
import { resetFollowingForTests } from '../../lib/followingStore';
import GlobalScoreboard from '../GlobalScoreboard';
import GlobalGameDetail from '../GlobalGameDetail';

/**
 * B32.1 — who (Everyone / Friends) and when (All time / This year / This month)
 * on the Global Scoreboard and on a game's Global page: the chips, the URL, what
 * is asked of the server, and what an empty board says.
 */

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const { handlers } = vi.hoisted(() => ({ handlers: new Set<(data: unknown) => void>() }));
vi.mock('../../lib/websocket', () => ({
  getSocket: () => ({
    on: (event: string, fn: (data: unknown) => void) => { if (event === 'score:new:global') handlers.add(fn); },
    off: (_: string, fn: (data: unknown) => void) => { handlers.delete(fn); },
    emit: vi.fn(),
  }),
}));

const LEON = '100000000000000002';
const GAME = {
  id: 'g1', name: 'Medieval Madness', display_name: null, manufacturer: 'Williams', year: 1997, type: 'pinball', subtype: null,
  platforms: ['vpx'], themes: [], designers: [], players: null, image_url: null, local_image_path: null, wheel_image_path: null,
  opdb_id: null, vps_id: null, igdb_id: null, ipdb_url: null, external_url: null, description: null,
  features: [], table_authors: [], table_download_urls: [], tutorial_urls: [], rules_urls: [],
};
const CARD = {
  card_id: 'g1::simulation', global_game_id: 'g1', category: 'simulation', name: 'Medieval Madness', display_name: null,
  manufacturer: 'Williams', year: 1997, type: 'pinball', image_url: null, local_image_path: null, wheel_image_path: null,
  platforms: '["vpx"]', score_count: 2, top_score: 900, last_submitted_at: null, popularity: 1, avg_rating: 0, rating_count: 0, top_scores: [],
};
const row = (rank: number, id: string | null, name: string, score: number) => ({
  rank, discord_user_id: id, player_key: id ?? `iscored:${name.toLowerCase()}`, iscored_username: name, display_name: null, score,
  photo_url: null, submitted_at: '2026-12-01T00:00:00.000Z', origin_type: 'game_room', origin_game_room_id: null, origin_room_name: null,
  origin_room_slug: null, origin_room_logo_url: null, origin_room_short_tag: null, avatar_hash: null, score_id: `s-${name}`,
  platform: null, engine: 'vpx', device: 'pc',
});

let calls: Array<{ url: string; auth: string | null }>;
let follows: string[];
let cards: unknown[];
let rows: unknown[];
const boardReads = () => calls.filter(c => c.url.startsWith('/api/global/scoreboard') && !c.url.includes('/players/'));
const lastRead = () => new URL(boardReads().at(-1)!.url, 'http://x').searchParams;

beforeEach(() => {
  resetFollowingForTests();
  localStorage.clear();
  handlers.clear();
  calls = []; follows = []; cards = [CARD]; rows = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null });
    const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body }) as unknown as Response;
    if (url === '/api/me/friends') {
      if (init?.method === 'POST') { follows.push(JSON.parse(init.body as string).friendUserId); return ok({}); }
      return ok(follows.map(id => ({ friend_user_id: id })));
    }
    if (url.includes('/players/')) return ok({ scores: [{ score_id: 's1', score: 900, submitted_at: '2026-12-01T00:00:00.000Z', engine: 'vpx', device: 'pc' }] });
    if (url.startsWith('/api/global/scoreboard/')) {
      return ok({ game: GAME, categories: rows.length ? [{ category: 'simulation', score_count: rows.length }] : [], category: rows.length ? 'simulation' : null, data: rows, total: rows.length, hasMore: false });
    }
    if (url.startsWith('/api/global/scoreboard')) return ok({ data: cards, total: cards.length, hasMore: false, hero: null });
    if (url.startsWith('/api/global/pins')) return ok({ pins: [] });
    if (url.startsWith('/api/global/games/g1/rating')) return ok({ avg_rating: 0, rating_count: 0, user_rating: null });
    if (url.startsWith('/api/global/games/g1/comments')) return ok([]);
    if (url.startsWith('/api/global/games/g1')) return ok(GAME);
    if (url.startsWith('/api/me/scoreboard-preferences')) return ok({});
    return ok([]);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const login = vi.fn();
function Where() { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; }
const where = () => screen.getByTestId('where').textContent;
function open(path: string, signedIn = true) {
  login.mockClear();
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ThemeProvider>
        <ViewerAuthContext.Provider
          value={{
            token: null, playerToken: signedIn ? 'tok' : null,
            discordUser: signedIn ? { discordId: 'me', username: 'Me', avatar: null } : null,
            loginWithDiscord: login, loginWithGoogle: vi.fn(), logoutPlayer: vi.fn(),
          }}
        >
          <Where />
          <Routes>
            <Route path="/scoreboard" element={<GlobalScoreboard />} />
            <Route path="/games/:globalGameId" element={<GlobalGameDetail />} />
          </Routes>
        </ViewerAuthContext.Provider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}
const chip = (name: string) => screen.findByRole('button', { name });

describe.each([['the Global Scoreboard', '/scoreboard'], ["a game's page", '/games/g1']])('who and when on %s', (_, path) => {
  it('starts on everyone and all time, with a plain URL and a plain request', async () => {
    open(path);
    expect(await chip('Everyone')).toHaveAttribute('aria-pressed', 'true');
    expect(await chip('All time')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Months and years run on UTC.')).toBeInTheDocument();
    await waitFor(() => expect(boardReads().length).toBeGreaterThan(0));
    expect(lastRead().has('window')).toBe(false);
    expect(lastRead().has('slice')).toBe(false);
  });

  it('puts a press in the URL, asks the server for it, and back again', async () => {
    open(`${path}?room=x`);
    fireEvent.click(await chip('This month'));
    fireEvent.click(await chip('Friends'));
    await waitFor(() => expect(lastRead().get('slice')).toBe('friends'));
    expect(lastRead().get('window')).toBe('month');
    expect(boardReads().at(-1)!.auth).toBe('Bearer tok');
    expect(where()).toBe(`${path}?room=x&slice=friends&window=month`);

    fireEvent.click(await chip('Everyone'));
    fireEvent.click(await chip('All time'));
    await waitFor(() => expect(lastRead().has('window')).toBe(false));
    expect(where()).toBe(`${path}?room=x`);
  });

  it('opens on what the link says', async () => {
    open(`${path}?slice=friends&window=year`);
    expect(await chip('Friends')).toHaveAttribute('aria-pressed', 'true');
    expect(await chip('This year')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(lastRead().get('slice')).toBe('friends'));
  });

  it("offers a signed-out viewer the log-in, over everyone's board, and comes back to Friends", async () => {
    open(path, false);
    expect(screen.queryByText(/just you and the players you follow/)).toBeNull();
    fireEvent.click(await chip('Friends'));
    const offer = (await screen.findByText(/just you and the players you follow/)).closest('[role="status"]') as HTMLElement;
    expect(await chip('Everyone')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(boardReads().length).toBeGreaterThan(0));
    expect(boardReads().every(c => !c.url.includes('slice=') && c.auth === null)).toBe(true);
    fireEvent.click(within(offer).getAllByRole('button')[0]);
    expect(login).toHaveBeenCalledWith('__global__', `${path}?slice=friends`);
  });

  it('says how to follow when nobody is followed yet', async () => {
    cards = []; rows = [];
    open(`${path}?slice=friends`);
    expect(await screen.findByText("You're not following anyone yet")).toBeInTheDocument();
    expect(screen.getByText(/press Follow beside a player/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add by username' })).toHaveAttribute('href', '/friends');
    fireEvent.click(screen.getByRole('button', { name: 'Show everyone' }));
    expect(where()).toBe(path);
  });

  it('says nobody you follow has a score when there are follows', async () => {
    cards = []; rows = []; follows = [LEON];
    open(`${path}?slice=friends&window=month`);
    expect(await screen.findByText(/^Nobody you follow has a score (here|on this table) this month$/)).toBeInTheDocument();
    expect(screen.queryByText("You're not following anyone yet")).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all time' }));
    expect(where()).toBe(`${path}?slice=friends`);
  });

  it('says nobody has scored in the window yet', async () => {
    cards = []; rows = [];
    open(`${path}?window=month`);
    expect(await screen.findByText(/^No scores( on this table)? this month yet$/)).toBeInTheDocument();
  });
});

describe('the Global Scoreboard', () => {
  it("carries the choice on a card's link", async () => {
    open('/scoreboard?slice=friends&window=month');
    await waitFor(() => expect(document.querySelector('a[href^="/games/g1"]')).not.toBeNull());
    const hrefs = [...document.querySelectorAll('a[href^="/games/g1"]')].map(a => a.getAttribute('href'));
    for (const href of hrefs) expect(href).toBe('/games/g1?category=simulation&slice=friends&window=month');
  });

  it('says why a Friends board is only my own scores', async () => {
    open('/scoreboard?slice=friends');
    expect(await screen.findByText(/so these are your own scores/)).toBeInTheDocument();
  });

  it('reads a Friends board again once for a burst of live scores', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    follows = [LEON];
    open('/scoreboard?slice=friends');
    await waitFor(() => expect(document.querySelector('a[href^="/games/g1"]')).not.toBeNull());
    const before = boardReads().length;
    const live = { globalGameId: 'g1', category: 'simulation', username: 'Stranger', gameName: 'Medieval Madness', score: 5_000_000 };
    act(() => { handlers.forEach(fn => fn(live)); handlers.forEach(fn => fn(live)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(boardReads().length).toBe(before + 1);
    expect(lastRead().get('slice')).toBe('friends');
  });
});

describe("a game's page", () => {
  it('has a Follow button on each account row, none on my own or an unlinked name, and it does not open the row', async () => {
    rows = [row(1, LEON, 'Leon', 900), row(2, 'me', 'Me', 800), row(3, null, 'Ghost', 700)];
    open('/games/g1');
    fireEvent.click(await chip('Follow Leon'));
    expect(await chip('Following Leon')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Follow/ })).toHaveLength(1);
    expect(calls.some(c => c.url.includes('/players/'))).toBe(false);
    expect(calls.filter(c => c.url === '/api/me/friends')).toHaveLength(2); // one read, one press
  });

  it('reads a Friends board again after a press, keeping the rows on screen', async () => {
    follows = ['100000000000000009'];
    rows = [row(1, LEON, 'Leon', 900)];
    open('/games/g1?slice=friends');
    const button = await chip('Follow Leon');
    const before = boardReads().length;
    fireEvent.click(button);
    await waitFor(() => expect(boardReads().length).toBe(before + 1));
    expect(screen.getAllByText('Leon').length).toBeGreaterThan(0);
  });

  it('opens a player on the scores of the board shown', async () => {
    rows = [row(1, LEON, 'Leon', 900)];
    open('/games/g1?window=year');
    fireEvent.click(await screen.findByText('Leon'));
    await waitFor(() => expect(calls.some(c => c.url.includes('/players/') && c.url.includes('window=year'))).toBe(true));
    expect(await screen.findByText(/^Scores this year/)).toBeInTheDocument();
  });
});
