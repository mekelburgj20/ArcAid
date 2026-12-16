import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import GameDetail from '../GameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';

/**
 * B45 - a game with a comma in its name and no live board: the page asks for
 * the score counts by name, and the server must get the name whole, or no
 * player's row can be opened.
 */
const NAME = 'The Good, the Bad and the Ugly';
const CARD = {
  gameId: `room_${NAME}`, gameName: NAME, tournamentName: '', imageUrl: null, gameStatus: 'ROOM', globalGameId: null,
  rankings: [{ rank: 1, discord_user_id: 'd1', iscored_username: 'Blondie', score: 4200, history_id: 11, source: 'sync' }],
};
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn((raw: string) => {
    const url = new URL(raw, 'http://x');
    if (url.pathname.endsWith('/score-counts')) {
      // The server's answer: one entry per whole name asked for.
      return ok({ counts: Object.fromEntries(url.searchParams.getAll('gameName').map(n => [n, n === NAME ? { blondie: 2 } : {}])) });
    }
    if (url.pathname.endsWith('/room-scores')) return ok({ data: [CARD] });
    if (url.pathname.endsWith(`/stats/game/${encodeURIComponent(NAME)}`)) {
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    }
    return ok([]);
  }) as unknown as typeof fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('a game with a comma in its name keeps its expandable rows', async () => {
  render(
    <MemoryRouter initialEntries={[`/room/games/${encodeURIComponent(NAME)}`]}>
      <ToastProvider>
        <ViewerAuthProvider>
          <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'room', roomName: 'Room' }}>
            <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
          </RoomContext.Provider>
        </ViewerAuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('button', { name: /Blondie/, expanded: false })).toBeInTheDocument();
});
