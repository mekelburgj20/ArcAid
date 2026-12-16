import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import GameDetail from '../GameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * B46 - a game with no live board shows its Room Scores card, whose id names no
 * game. Deleting a score there asked the score counts by that id, was told
 * "nobody", and every player's row lost its expand arrow.
 */
const NAME = 'Whirlwind';
let scores: Array<{ id: number; player: string; score: number }>;
let asked: string[];

const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId: 'disc-admin', username: 'Admin', avatar: null, exp: Math.floor(Date.now() / 1000) + 3600, role: 'room_admin', gameRoomIds: ['room-1'],
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: 'disc-admin', username: 'Admin', avatar: null }));
  scores = [
    { id: 1, player: 'Ada', score: 900 }, { id: 2, player: 'Ada', score: 500 },
    { id: 3, player: 'Ben', score: 800 }, { id: 4, player: 'Ben', score: 400 },
  ];
  asked = [];
  vi.stubGlobal('fetch', vi.fn((raw: string, init?: RequestInit) => {
    const url = new URL(raw, 'http://x');
    asked.push(url.pathname + url.search);
    if (init?.method === 'DELETE') {
      scores = scores.filter(s => !url.pathname.endsWith(`/${s.id}`));
      return ok({ success: true });
    }
    if (url.pathname.endsWith('/score-counts')) {
      const counts: Record<string, number> = {};
      for (const s of scores) counts[s.player.toLowerCase()] = (counts[s.player.toLowerCase()] ?? 0) + 1;
      return ok({ counts: { [NAME]: counts } });
    }
    // By id the server knows no such game: an empty answer, not an error.
    if (url.pathname.includes('/score-counts/')) return ok({});
    if (url.pathname.endsWith('/room-scores')) {
      const best = [...new Set(scores.map(s => s.player))].map(p => scores.filter(s => s.player === p).sort((a, b) => b.score - a.score)[0]);
      return ok({ data: [{
        gameId: `room_${NAME}`, gameName: NAME, tournamentName: '', imageUrl: null, gameStatus: 'ROOM', globalGameId: null,
        rankings: best.sort((a, b) => b.score - a.score).map((s, i) => ({
          rank: i + 1, discord_user_id: s.player, iscored_username: s.player, score: s.score, history_id: s.id, source: 'community',
        })),
      }] });
    }
    if (url.pathname.includes(`/leaderboard/room_`) || /\/stats\/game\/[^/]+$/.test(url.pathname)) {
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    }
    return ok([]);
  }) as unknown as typeof fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('keeps the expand arrows, and the right ones, after a delete on a Room Scores card', async () => {
  render(
    <MemoryRouter initialEntries={[`/room/games/${NAME}`]}>
      <ToastProvider>
        <ViewerAuthProvider>
          <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'room', roomName: 'Room' }}>
            <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
          </RoomContext.Provider>
        </ViewerAuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: /Ben/, expanded: false });
  await screen.findByRole('button', { name: /Ada/, expanded: false });

  asked = [];
  fireEvent.click(screen.getAllByRole('button', { name: /Delete this score/ })[0]);
  await waitForRealDialog();
  const dialog = document.querySelector('.arc-dialog')!;
  fireEvent.click([...dialog.querySelectorAll('button')].find(b => /delete/i.test(b.textContent ?? ''))!);

  // Ada's best went; her lower score takes the row, with nothing left to open.
  await waitFor(() => expect(screen.getAllByText('500').length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.queryByRole('button', { name: /Ada/, expanded: false })).toBeNull());
  expect(screen.getByRole('button', { name: /Ben/, expanded: false })).toBeInTheDocument();
  expect(asked.filter(a => a.includes('/score-counts/') || a.includes('/leaderboard/'))).toEqual([]);
});
