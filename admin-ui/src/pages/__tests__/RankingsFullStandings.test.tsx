import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import RankingsFullStandings from '../RankingsFullStandings';
import { RoomContext } from '../../contexts/RoomContext';

/** A55: a ranked row opens its player, except an AtGames player nobody linked. */
afterEach(() => { vi.unstubAllGlobals(); });

describe('RankingsFullStandings', () => {
  it('two players named Bob are two rows, and only the room player is a link', async () => {
    const row = { total_points: 10, games_played: 1, avatar_hash: null, avatar_url: null };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        group: { id: 'g', name: 'Group', description: '', rank_method: 'max_10', best_n: 5, min_games: 1 },
        rankings: [
          { ...row, rank: 1, iscored_username: 'Bob', display_name: null, discord_user_id: 'atgames:77' },
          { ...row, rank: 2, iscored_username: 'Bob', display_name: 'Bobby Room', discord_user_id: '400000000000000001' },
        ],
      }),
    })) as unknown as typeof fetch);
    render(
      <MemoryRouter initialEntries={['/rtx/rankings/g']}>
        <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'rtx', roomName: 'RTX' }}>
          <Routes><Route path="/:slug/rankings/:groupId" element={<RankingsFullStandings />} /></Routes>
        </RoomContext.Provider>
      </MemoryRouter>,
    );
    expect((await screen.findByText('Bob')).closest('a')).toBeNull();
    expect(screen.getByText('Bobby Room').closest('a')).toHaveAttribute('href', '/rtx/players/Bob');
  });
});
