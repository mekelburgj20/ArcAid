import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ViewerAuthContext } from '../../contexts/ViewerAuthContext';
import { ThemeProvider } from '../../components/ThemeProvider';
import { ToastProvider } from '../../components/ToastProvider';
import { resetFollowingForTests } from '../../lib/followingStore';
import { loadRealDialog } from '../../test/dialogTestUtils';
import GlobalScoreboard from '../GlobalScoreboard';
import GlobalGameDetail from '../GlobalGameDetail';
import Standings from '../Standings';

/** B32.5 - the country, state and birth-decade boards, on the three pages that have them. */

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
vi.mock('../../lib/websocket', () => ({ getSocket: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }) }));

const GAME = {
  id: 'g1', name: 'Medieval Madness', display_name: null, manufacturer: 'Williams', year: 1997, type: 'pinball', subtype: null,
  platforms: ['vpx'], themes: [], designers: [], features: [], table_authors: [], table_download_urls: [], tutorial_urls: [], rules_urls: [],
};
const NOTHING_SET = {
  country: null, state: null, birth_decade: null, show_country: false, show_state: false, show_decade: false,
  country_change_at: null, state_change_at: null, decade_change_at: null, boards: [] as string[],
};
const MINE = { ...NOTHING_SET, country: 'US', state: 'US-AL', show_country: true, boards: ['country-US', 'state-US-AL'] };
const line = (place: number, user_id: string, name: string) => ({
  user_id, name, avatar_hash: null, avatar_url: null, place, points: 40, tables_counted: 2, tables_played: 2, is_me: user_id === 'me',
});
const entry = (rank: number, name: string) => ({
  rank, discord_user_id: `1000000000000000${rank}`, player_key: name, iscored_username: name, display_name: null, score: 900 - rank,
  photo_url: null, submitted_at: '2026-12-01T00:00:00.000Z', origin_type: 'game_room', avatar_hash: null, score_id: `s-${name}`, engine: 'vpx', device: 'pc',
});

let profile: object;
let inUse: string[];
let standings: object[];
let rows: object[];
let calls: string[];
beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  resetFollowingForTests();
  localStorage.clear();
  profile = MINE; inUse = ['country-CA', 'country-US', 'state-US-GA', 'born-2000']; standings = []; rows = []; calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body }) as unknown as Response;
    if (url === '/api/me/standings-profile') return ok(profile);
    if (url === '/api/global/board-groups') return ok({ boards: inUse });
    if (url.startsWith('/api/global/standings')) return ok({ data: standings, me: null, total: standings.length, hasMore: false });
    if (url.startsWith('/api/global/scoreboard/')) return ok({ game: GAME, categories: [], category: null, data: rows, total: rows.length, hasMore: false });
    if (url.startsWith('/api/global/scoreboard')) return ok({ data: [], total: 0, hasMore: false, hero: null });
    if (url.startsWith('/api/global/pins')) return ok({ pins: [] });
    if (url.startsWith('/api/global/games/g1/rating')) return ok({ avg_rating: 0, rating_count: 0, user_rating: null });
    if (url.startsWith('/api/global/games/g1/comments')) return ok([]);
    if (url.startsWith('/api/global/games/g1')) return ok(GAME);
    if (url.startsWith('/api/me/scoreboard-preferences')) return ok({});
    return ok([]);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

function Where() { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; }
function open(path: string, signedIn = true) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ThemeProvider>
        <ToastProvider>
          <ViewerAuthContext.Provider
            value={{
              token: null, playerToken: signedIn ? 'tok' : null,
              discordUser: signedIn ? { discordId: 'me', username: 'Me', avatar: null } : null,
              loginWithDiscord: vi.fn(), loginWithGoogle: vi.fn(), logoutPlayer: vi.fn(),
            }}
          >
            <Where />
            <Routes>
              <Route path="/scoreboard" element={<GlobalScoreboard />} />
              <Route path="/games/:globalGameId" element={<GlobalGameDetail />} />
              <Route path="/standings" element={<Standings />} />
            </Routes>
          </ViewerAuthContext.Provider>
        </ToastProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}
const MORE = 'More boards: country, state and birth decade';
const PAGES: Array<[string, string, string]> = [
  ['the Global Scoreboard', '/scoreboard', '/api/global/scoreboard?'],
  ["a table's page", '/games/g1', '/api/global/scoreboard/g1?'],
  ['the Standings', '/standings', '/api/global/standings?'],
];

describe.each(PAGES)('on %s', (_, path, api) => {
  const lastSlice = () => new URL(calls.filter(u => u.startsWith(api)).at(-1)!, 'http://x').searchParams.get('slice');

  it('offers the viewer their own boards first, then every other one in use', async () => {
    open(`${path}?window=month`);
    fireEvent.click(await screen.findByRole('button', { name: MORE }));
    const dialog = await screen.findByRole('dialog');
    const own = await within(dialog).findByRole('list', { name: 'Your boards' });
    expect(within(own).getAllByRole('listitem').map(i => i.textContent)).toEqual([
      "United StatesYour country · you're on it", "AlabamaYour state · you're not on it",
    ]);
    expect(within(dialog).getByText(/No birth decade set yet/)).toBeInTheDocument();
    const others = await within(dialog).findByLabelText('Other boards');
    expect(within(others).getAllByRole('option').map(o => o.textContent)).toEqual([
      'Choose a board', 'Canada', 'Georgia (United States)', 'Born 2000 or later',
    ]);

    fireEvent.click(within(own).getByRole('button', { name: 'Alabama' }));
    await waitFor(() => expect(lastSlice()).toBe('state-US-AL'));
    expect(screen.getByTestId('where')).toHaveTextContent('slice=state-US-AL');
    expect(screen.getByTestId('where')).toHaveTextContent('window=month');
    const chip = await screen.findByRole('button', { name: 'Alabama: choose another board' });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Everyone' })).toHaveAttribute('aria-pressed', 'false');
    // Said once: by "Your place" on the Standings, under the chips everywhere else.
    expect(await screen.findAllByText(/You are not on this board/)).toHaveLength(1);
    expect(screen.getByRole('link', { name: /^Turn it on/ })).toHaveAttribute('href', '/account/settings#standings-profile');
  });

  it('opens another board from the list', async () => {
    open(path);
    fireEvent.click(await screen.findByRole('button', { name: MORE }));
    fireEvent.change(await screen.findByLabelText('Other boards'), { target: { value: 'country-CA' } });
    await waitFor(() => expect(lastSlice()).toBe('country-CA'));
  });

  it('shows somebody who has set nothing where to set it', async () => {
    profile = NOTHING_SET;
    open(path);
    fireEvent.click(await screen.findByRole('button', { name: MORE }));
    expect(await screen.findByRole('link', { name: 'Set up my Standings profile' })).toHaveAttribute('href', '/account/settings#standings-profile');
  });

  it('opens for somebody logged out, and asks nothing about them', async () => {
    open(`${path}?slice=born-2000`, false);
    await waitFor(() => expect(lastSlice()).toBe('born-2000'));
    expect(await screen.findByRole('button', { name: 'Born 2000 or later: choose another board' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Log in to set your own' })).toBeInTheDocument();
    expect(calls).not.toContain('/api/me/standings-profile');
  });

  it('names the board when nobody on it has a score', async () => {
    open(`${path}?slice=country-CA&window=month`);
    expect(await screen.findByText(/^Canada: no scores .*this month yet$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all time' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`${path}?slice=country-CA`));
  });
});

describe('a small board', () => {
  it('says how many players it has, on the Standings and on a table', async () => {
    standings = [line(1, 'me', 'Me')];
    rows = [entry(1, 'Leon'), entry(2, 'Pete')];
    const first = open('/standings?slice=country-US');
    expect(await screen.findByText('1 of 1: only one player here so far.')).toBeInTheDocument();
    first.unmount();
    open('/games/g1?slice=country-US');
    expect(await screen.findByText('Only 2 players here so far.')).toBeInTheDocument();
  });

  it('says nothing on the Everyone board', async () => {
    standings = [line(1, 'me', 'Me')];
    open('/standings');
    await screen.findByText('1 player');
    expect(screen.queryByTestId('small-board')).toBeNull();
  });
});

describe('Your place on the Standings', () => {
  const mine = () => screen.findByTestId('standings-me');
  it('tells a player with the switch off that they are not on the board', async () => {
    open('/standings?slice=state-US-AL');
    await waitFor(async () => expect(await mine()).toHaveTextContent('You are not on this board: Alabama. Turn it on in your settings'));
  });
  it("does not offer a switch for somebody else's board", async () => {
    open('/standings?slice=country-CA');
    await waitFor(async () => expect(await mine()).toHaveTextContent(/^.*You are not on this board: Canada\.$/));
  });
  it('still says no points yet to somebody who is on it', async () => {
    open('/standings?slice=country-US');
    await waitFor(async () => expect(await mine()).toHaveTextContent('You have no points here yet.'));
  });
});
