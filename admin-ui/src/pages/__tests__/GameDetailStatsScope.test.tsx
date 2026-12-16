import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import GameDetail from '../GameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';

/** B40.2 + B40.3 — the Stats tab's scope switch: This room / My rooms / Global. */

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signIn() {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId: 'u-me', username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [],
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: 'u-me', username: 'Tester', avatar: null }));
}

const me = (rank: number, best: number) => ({ rank, players: 9, best, plays: 2, lastPlayed: '2026-12-03T00:00:00.000Z', trend: [] });
const boardOf = (category: string, engine: string, top: object[], mine: object | null, players = top.length) => ({
  category, score_count: players, players, top, me: mine,
  ladder: [{ engine, players, median: 1, top25: 2, top10: 3, record: 4 }],
});
const GLOBAL = {
  linked: true, globalGameId: 'gg-1',
  boards: [
    boardOf('simulation', 'vpx', [{ rank: 1, name: 'World Best', best: 111_000, mine: false }, { rank: 2, name: 'Tester', best: 5_500, mine: true }], me(2, 5_500), 250),
    boardOf('arcade_style', 'fx', [{ rank: 1, name: 'Fx Best', best: 222_000, mine: false }], null),
  ],
};
const MY_ROOMS = {
  linked: true, globalGameId: 'gg-1',
  rooms: [{ id: 'room-1', slug: 'mox', name: "Mox's Game Room" }, { id: 'room-2', slug: 'rtx', name: 'RTX Pinball' }],
  boards: [boardOf('simulation', 'vpx', [
    { rank: 1, name: 'JOE', best: 333_000, mine: false, room: 'RTX Pinball' },
    { rank: 2, name: 'JOE', best: 300_000, mine: false, room: "Mox's Game Room" },
  ], null)],
};

type Answer = { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;
let calls: string[];
let answers: Record<string, () => Answer>;

function stubFetch(over: Partial<Record<'global' | 'my-rooms', () => Answer>> = {}) {
  calls = [];
  answers = { global: () => ({ body: GLOBAL }), 'my-rooms': () => ({ body: MY_ROOMS }), ...over };
  const reply = ({ status = 200, body }: { status?: number; body: unknown }) =>
    ({ ok: status < 400, status, json: () => Promise.resolve(body) });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const scope = /\/scope\/(global|my-rooms)$/.exec(url)?.[1];
    if (scope) return reply(await answers[scope]());
    if (url.endsWith('/stats/game/Spider-Man/players')) {
      return reply({ body: [{ rank: 1, player_key: 'u-x', iscored_username: 'RoomBest', best_score: 900, times_played: 1, last_played: '2026-12-01' }] });
    }
    if (url.endsWith('/stats/game/Spider-Man/me')) return reply({ body: { stats: null } });
    if (url.endsWith('/stats/game/Spider-Man')) return reply({ status: 404, body: {} });
    if (url.includes('/room-scores')) return reply({ body: { data: [] } });
    return reply({ body: [] });
  }) as unknown as typeof fetch);
}

function Address() {
  const l = useLocation();
  return <output data-testid="address">{l.pathname + l.search}</output>;
}
const address = () => screen.getByTestId('address').textContent;
const open = (search = '', room = 'room-1') => render(
  <MemoryRouter initialEntries={[`/mox/games/Spider-Man${search}`]}>
    <ToastProvider>
      <ViewerAuthProvider>
        <RoomContext.Provider value={{ roomId: room, roomSlug: 'mox', roomName: "Mox's Game Room" }}>
          <Address />
          <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
        </RoomContext.Provider>
      </ViewerAuthProvider>
    </ToastProvider>
  </MemoryRouter>,
);
const scopeCalls = () => calls.filter(u => u.includes('/scope/'));

describe('GameDetail — the Stats tab scope switch', () => {
  beforeEach(() => { localStorage.clear(); });

  it('opens on This room, asks for no other scope, and puts a choice in the URL', async () => {
    signIn();
    stubFetch();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Stats' }));
    expect(screen.getByRole('tab', { name: 'This room' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('RoomBest')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Enter a player name...')).toBeInTheDocument();
    expect(scopeCalls()).toEqual([]);

    fireEvent.click(screen.getByRole('tab', { name: 'Global' }));
    expect(address()).toBe('/mox/games/Spider-Man?stats=global');
    expect(await screen.findByText('World Best')).toBeInTheDocument();
    expect(screen.queryByText('RoomBest')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'This room' }));
    expect(address()).toBe('/mox/games/Spider-Man');
    expect(screen.getByText('RoomBest')).toBeInTheDocument();
  });

  it('opens a Global link on Global: shared scores only, You, the ladder, one board per kind of table', async () => {
    signIn();
    stubFetch();
    open('?stats=global');
    expect(await screen.findByText('World Best')).toBeInTheDocument();
    expect(screen.getByText(/Shared scores only/)).toBeInTheDocument();
    expect(screen.getByText(/A score synced from iScored is never on the Global Scoreboard/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the full board' })).toHaveAttribute('href', '/games/gg-1');
    expect(within(screen.getByTestId('you-panel')).getByText('#2 of 9')).toBeInTheDocument();
    expect(within(screen.getByTestId('score-ladder')).getByText('Visual Pinball X')).toBeInTheDocument();
    expect(screen.getByText('The first 2 of 250 players.')).toBeInTheDocument();
    expect(screen.queryByText('Fx Best')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Arcade-Style' }));
    expect(address()).toBe('/mox/games/Spider-Man?stats=global&board=arcade_style');
    expect(screen.getByText('Fx Best')).toBeInTheDocument();
    expect(screen.queryByText('World Best')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('you-panel')).getByText(/no score on this board yet/)).toBeInTheDocument();
    expect(scopeCalls()).toHaveLength(1);
  });

  it('My rooms names the rooms it counted and the room of each best', async () => {
    signIn();
    stubFetch();
    open('?stats=my-rooms');
    const top = await screen.findByTestId('top-players');
    expect(within(top).getAllByText('JOE')).toHaveLength(2);
    expect(within(top).getByText('RTX Pinball')).toBeInTheDocument();
    expect(screen.getByText("Counting your 2 rooms: Mox's Game Room, RTX Pinball.")).toBeInTheDocument();
    expect(screen.queryByText(/You have not joined the room you are looking at/)).not.toBeInTheDocument();
  });

  it('says so when the room on screen is not one of them', async () => {
    signIn();
    stubFetch();
    open('?stats=my-rooms', 'room-9');
    expect(await screen.findByText(/You have not joined the room you are looking at/)).toBeInTheDocument();
  });

  it('signed out, My rooms offers the log-in and asks the server nothing; Global still answers', async () => {
    stubFetch();
    open('?stats=my-rooms');
    expect(await screen.findByText('Log in to see your rooms')).toBeInTheDocument();
    expect(scopeCalls()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    // Back to this very view, not the lobby.
    expect(localStorage.getItem('arcaid_player_return')).toBe(window.location.pathname + window.location.search);

    fireEvent.click(screen.getByRole('tab', { name: 'Global' }));
    expect(await screen.findByText('World Best')).toBeInTheDocument();
    expect(within(screen.getByTestId('you-panel')).getByText(/Log in to see your rank/)).toBeInTheDocument();
  });

  it('a game with no catalogue link says so, and draws no empty board', async () => {
    signIn();
    stubFetch({ global: () => ({ body: { linked: false } }) });
    open('?stats=global');
    expect(await screen.findByText("Only this room's scores can be counted")).toBeInTheDocument();
    expect(screen.queryByTestId('you-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('score-ladder')).not.toBeInTheDocument();
  });

  it('says which emptiness it is: no rooms, or no scores', async () => {
    signIn();
    stubFetch({
      'my-rooms': () => ({ body: { linked: true, globalGameId: 'gg-1', rooms: [], boards: [] } }),
      global: () => ({ body: { linked: true, globalGameId: 'gg-1', boards: [] } }),
    });
    open('?stats=my-rooms');
    expect(await screen.findByText('You have not joined a room yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Global' }));
    expect(await screen.findByText('Nobody has shared a score on this game yet.')).toBeInTheDocument();
  });

  it("never shows one scope's numbers under another, however late an answer lands", async () => {
    signIn();
    let landGlobal: (a: { body: unknown }) => void = () => {};
    let landRooms: (a: { body: unknown }) => void = () => {};
    stubFetch({
      global: () => new Promise(r => { landGlobal = r; }),
      'my-rooms': () => new Promise(r => { landRooms = r; }),
    });
    open('?stats=global');
    expect(await screen.findByText('Loading stats')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'My rooms' }));
    expect(screen.getByText('Loading stats')).toBeInTheDocument();

    // Global's answer arrives after the switch: dropped.
    await act(async () => { landGlobal({ body: GLOBAL }); });
    expect(screen.queryByText('World Best')).not.toBeInTheDocument();
    expect(screen.getByText('Loading stats')).toBeInTheDocument();

    await act(async () => { landRooms({ body: MY_ROOMS }); });
    expect(await screen.findAllByText('JOE')).toHaveLength(2);

    // Back to Global: a skeleton, not My rooms' rows, until Global answers again.
    fireEvent.click(screen.getByRole('tab', { name: 'Global' }));
    expect(screen.queryByText('JOE')).not.toBeInTheDocument();
    expect(screen.getByText('Loading stats')).toBeInTheDocument();
  });

  it('says a failed read failed, and a refused one was refused', async () => {
    signIn();
    stubFetch({ global: () => ({ status: 500, body: {} }), 'my-rooms': () => ({ status: 401, body: {} }) });
    open('?stats=global');
    expect(await screen.findByTestId('stats-scope-failed')).toHaveTextContent("Couldn't load these stats");
    fireEvent.click(screen.getByRole('tab', { name: 'My rooms' }));
    expect(await screen.findByText('These stats could not be opened')).toBeInTheDocument();
    answers['my-rooms'] = () => ({ body: MY_ROOMS });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('top-players')).toBeInTheDocument();
  });

  // B43: the page's own link and the tab's Global scope are one game.
  describe('the Global Scoreboard link', () => {
    const board = { gameId: 'g1', gameName: 'Spider-Man', tournamentName: 'Weekly', tournamentType: 'DG', imageUrl: null,
      gameStatus: 'ACTIVE', rankings: [], globalGameId: 'found-by-name' };
    // Any other read of the game answers as Spider-Man's does; `asked` keeps the real address.
    let asked: string[];
    const withLink = (linked: string | null, path = 'Spider-Man') => {
      asked = [];
      stubFetch();
      const rest = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        asked.push(url);
        const answer = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
        if (url.endsWith(`/games/${path}/catalogue-game`)) return answer({ globalGameId: linked });
        if (url.endsWith('/leaderboard')) return answer([board]);
        if (url.startsWith('/api/global/games/')) return answer(null);
        return rest(url.replace(path, 'Spider-Man'));
      }) as unknown as typeof fetch);
    };

    it('opens the linked game, not the one the board card found by name', async () => {
      withLink('gg-1');
      open();
      expect(await screen.findByRole('link', { name: /Global Scoreboard/ })).toHaveAttribute('href', '/games/gg-1?from=mox');
      expect(asked.filter(u => u.includes('found-by-name'))).toEqual([]);
    });

    it('is not there when the game has no link', async () => {
      withLink(null);
      open();
      expect(await screen.findByText('Weekly')).toBeInTheDocument();
      await act(async () => {});
      expect(asked.some(u => u.endsWith('/catalogue-game'))).toBe(true);
      expect(screen.queryByRole('link', { name: /Global Scoreboard/ })).not.toBeInTheDocument();
      expect(asked.filter(u => u.includes('found-by-name'))).toEqual([]);
    });

    it('asks for a name with a percent sign encoded once', async () => {
      withLink('gg-1', '100%25%20Pinball');
      render(
        <MemoryRouter initialEntries={['/mox/games/100%25%20Pinball']}>
          <ToastProvider><ViewerAuthProvider>
            <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'mox', roomName: "Mox's Game Room" }}>
              <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
            </RoomContext.Provider>
          </ViewerAuthProvider></ToastProvider>
        </MemoryRouter>,
      );
      expect(await screen.findByText('100% Pinball')).toBeInTheDocument();
      const named = asked.filter(u => u.includes('Pinball'));
      expect(named.length).toBeGreaterThan(3);
      for (const u of named) expect(u).toMatch(/100%25%20Pinball/);
    });
  });
});
