import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';
import IdentityClaims from '../IdentityClaims';
import ComparePlayers from '../ComparePlayers';

/** D29 - two more pages that fell back to an id for a player with no name. */
const ID = '222222222222222222';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const body = url.includes('/identity-claims')
      ? { requests: [{ id: 1, claimant_user_id: ID, iscored_username: 'OldAlias', requested_at: '2026-12-01T00:00:00Z', display_name: null, username: null, scores_in_room: 3 }] }
      : url.includes('/stats/enhanced/players')
        ? [{ discord_user_id: ID, iscored_username: null, display_name: null }]
        : [];
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }) as unknown as typeof fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });

const room = { roomId: 'room-1', roomSlug: 'rtx', roomName: 'RTX' };

describe('names, not ids (D29)', () => {
  it('Identity claims: a claimant with no name is "A player"', async () => {
    render(
      <MemoryRouter>
        <ToastProvider>
          <RoomContext.Provider value={room}><IdentityClaims /></RoomContext.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/^A player wants /)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(ID);
  });

  it('Compare players: a player with no name is "A player", not "User 2222"', async () => {
    render(
      <MemoryRouter initialEntries={['/rtx/stats/compare']}>
        <RoomContext.Provider value={room}>
          <Routes><Route path="/:slug/stats/compare" element={<ComparePlayers />} /></Routes>
        </RoomContext.Provider>
      </MemoryRouter>,
    );
    expect((await screen.findAllByText('A player')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/User 2222/)).toBeNull();
  });
});
