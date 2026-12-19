import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import GameDetail from '../GameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';

/**
 * B39 + B40.1 (v2.310.0) — the room game page's tabs.
 *
 * B39: the Community tab read `community_scores` alone (scores typed on the
 * website), so most tables said "No community scores yet" over a board full of
 * Witness and iScored scores. It is gone: every game opens on Leaderboard,
 * which carries Submit Score and says so when the room has no score yet.
 *
 * B40.1: Player Stats became Stats, with a You panel found by the viewer's
 * account (no typed name), the score ladder per engine, and tiles that say
 * they count this room only.
 */

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signInAs(discordId: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId, username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [],
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

const STATS = {
  gameName: 'Spider-Man', timesPlayed: 4, avgScore: 1, uniquePlayers: 3,
  allTimeHigh: 900, allTimeHighPlayer: 'Top', recentResults: [],
};
const CARD = {
  gameId: 'room_spider-man', gameName: 'Spider-Man', tournamentName: 'Room Scores', imageUrl: null,
  gameStatus: 'ROOM', globalGameId: null,
  rankings: [
    { rank: 1, discord_user_id: 'u-top', iscored_username: 'Top', score: 900, history_id: 1, source: 'vpx', submitted_by_user_id: 'u-top' },
    { rank: 2, discord_user_id: 'u-me', iscored_username: 'Mox', score: 500, history_id: 2, source: 'vpx', submitted_by_user_id: 'u-me' },
  ],
};
const PLAYERS = [
  { rank: 1, player_key: 'u-top', iscored_username: 'Top', best_score: 900, times_played: 1, last_played: '2026-12-01T00:00:00.000Z' },
  { rank: 2, player_key: 'u-me', iscored_username: 'Mox', best_score: 500, times_played: 3, last_played: '2026-12-03T00:00:00.000Z' },
  { rank: 3, player_key: 'iscored:low', iscored_username: 'Low', best_score: 100, times_played: 1, last_played: '2026-11-01T00:00:00.000Z' },
];
const LADDER = [{ engine: 'vpx', players: 3, median: 500, top25: 900, top10: 900, record: 900 }];
const ME = {
  rank: 2, players: 3, best: 500, plays: 3, lastPlayed: '2026-12-03T00:00:00.000Z',
  trend: [
    { score: 300, at: '2026-12-01T00:00:00.000Z' },
    { score: 500, at: '2026-12-02T00:00:00.000Z' },
    { score: 400, at: '2026-12-03T00:00:00.000Z' },
  ],
};

let calls: string[] = [];

function stubFetch(opts: { empty?: boolean } = {}) {
  calls = [];
  const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const fetchMock = vi.fn((url: string) => {
    calls.push(url);
    if (url.endsWith('/leaderboard')) return ok([]);
    if (url.includes('/room-scores')) return ok({ data: opts.empty ? [] : [CARD] });
    if (url.includes('/score-counts')) return ok({ counts: {} });
    if (url.endsWith('/stats/game/Spider-Man/players')) return ok(opts.empty ? [] : PLAYERS);
    if (url.endsWith('/stats/game/Spider-Man/ladder')) return ok(opts.empty ? [] : LADDER);
    if (url.endsWith('/stats/game/Spider-Man/me')) return ok({ stats: opts.empty ? null : ME });
    if (/\/stats\/game\/Spider-Man$/.test(url)) {
      return opts.empty
        ? Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ error: 'Game not found' }) })
        : ok(STATS);
    }
    return ok([]);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/mox/games/Spider-Man']}>
      <ToastProvider>
        <ViewerAuthProvider>
          <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'mox', roomName: "Mox's Game Room" }}>
            <Routes>
              <Route path="/:slug/games/:name" element={<GameDetail />} />
            </Routes>
          </RoomContext.Provider>
        </ViewerAuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

const tab = (name: string) => screen.getByRole('button', { name });

describe('GameDetail — tabs after B39 and B40.1', () => {
  beforeEach(() => { localStorage.clear(); });

  it('has no Community tab and opens on Leaderboard, with Submit Score there', async () => {
    stubFetch();
    renderPage();
    await screen.findAllByText('Mox');
    expect(screen.queryByRole('button', { name: 'Community' })).not.toBeInTheDocument();
    expect(tab('Leaderboard')).toBeInTheDocument();
    expect(tab('Stats')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Player Stats' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit Score' })).toBeInTheDocument();
    // The community reads are gone with the tab.
    expect(calls.some(u => u.includes('/community-scores'))).toBe(false);
  });

  it('labels the tiles as this room only, with Tournament runs and no Avg Score', async () => {
    stubFetch();
    renderPage();
    await screen.findByText('Tournament runs');
    expect(screen.getByRole('heading', { name: 'In this room' })).toBeInTheDocument();
    expect(screen.queryByText('Times Featured')).not.toBeInTheDocument();
    expect(screen.queryByText('Avg Score')).not.toBeInTheDocument();
  });

  it('says so when the room has no score for the game yet, and still offers Submit', async () => {
    stubFetch({ empty: true });
    renderPage();
    expect(await screen.findByText('No scores for this game in this room yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit Score' })).toBeInTheDocument();
  });

  it("shows the signed-in viewer's own row, the ladder, and marks them in Top Players", async () => {
    signInAs('u-me');
    stubFetch();
    renderPage();
    await screen.findAllByText('Mox');
    fireEvent.click(tab('Stats'));

    const you = await screen.findByTestId('you-panel');
    expect(await within(you).findByText('#2 of 3')).toBeInTheDocument();
    expect(within(you).getByText('500')).toBeInTheDocument();
    expect(within(you).getByText(/Your last 3 scores/)).toBeInTheDocument();

    const ladder = screen.getByTestId('score-ladder');
    expect(within(ladder).getByText('Visual Pinball X')).toBeInTheDocument();
    expect(within(ladder).getByText('Top 25%')).toBeInTheDocument();
    expect(within(ladder).getByText('3 players')).toBeInTheDocument();

    expect(screen.getByText('You', { selector: 'span' })).toBeInTheDocument();
    // No typed name: the lookup box starts empty.
    expect((screen.getByPlaceholderText('Enter a player name...') as HTMLInputElement).value).toBe('');
  });

  it('asks a signed-out viewer to log in, and never asks the server for their row', async () => {
    stubFetch();
    renderPage();
    await screen.findAllByText('Mox');
    fireEvent.click(tab('Stats'));
    const you = await screen.findByTestId('you-panel');
    expect(within(you).getByRole('button', { name: 'Log in' })).toBeInTheDocument();
    expect(calls.some(u => u.endsWith('/me'))).toBe(false);
  });

  it('tells a signed-in viewer with no score here how to get one', async () => {
    signInAs('u-new');
    stubFetch({ empty: true });
    renderPage();
    await screen.findByText('No scores for this game in this room yet.');
    fireEvent.click(tab('Stats'));
    const you = await screen.findByTestId('you-panel');
    expect(await within(you).findByText(/You have no score on this game in this room yet/)).toBeInTheDocument();
    expect(within(you).getByRole('button', { name: 'Submit Score' })).toBeInTheDocument();
  });
});
