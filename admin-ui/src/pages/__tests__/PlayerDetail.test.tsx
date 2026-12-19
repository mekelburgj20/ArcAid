import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import PlayerDetail from '../PlayerDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';

/**
 * Unlinked-player affordances (ROADMAP, S14 field-testing follow-up), parts
 * (a) disabled Follow + (c) admin hint. Mirrors PublicLayout.test.tsx's
 * fakeJwt/signInAs pattern (jwt payload → localStorage, no real auth call).
 */
function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(payload: object): string {
  return `${b64url({ alg: 'none' })}.${b64url(payload)}.sig`;
}

function signInAs(discordId: string, claims: Record<string, unknown> = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem(
    'arcaid_player_token',
    fakeJwt({ discordId, username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [], ...claims }),
  );
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

const STATS_BASE = {
  iscoredUsername: 'TargetAlias',
  totalGamesPlayed: 3,
  totalWins: 1,
  winPercentage: 33,
  avg_finish_position: 2.0,
  top5_rate: 1,
  champion_streak: 0,
  bestGame: null,
  recentScores: [],
};

function stubFetch(discordUserId: string | null) {
  const fetchMock = vi.fn((url: string) => {
    if (url.includes('/stats/enhanced/player/')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...STATS_BASE, discordUserId }) });
    }
    if (url.includes('/api/me/friends')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ViewerAuthProvider>
        <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'rtx_pinball', roomName: 'RTX Pinball' }}>
          <Routes>
            <Route path="/:slug/players/:id" element={<PlayerDetail />} />
          </Routes>
        </RoomContext.Provider>
      </ViewerAuthProvider>
    </MemoryRouter>,
  );
}

describe('PlayerDetail — unlinked-player Follow affordance (a)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('shows a disabled Follow button with an explanatory tooltip when the player has no Discord identity', async () => {
    signInAs('viewer-1');
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    const btn = await screen.findByRole('button', { name: /Follow — unavailable/i });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', "This player hasn't linked Discord yet");
    // The active, clickable Follow button must NOT also be present.
    expect(screen.queryByRole('button', { name: 'Follow TargetAlias' })).toBeNull();
  });

  it('shows an active Follow button when the player has a linked Discord identity (non-regression)', async () => {
    signInAs('viewer-2');
    stubFetch('target-1');

    renderAt('/rtx_pinball/players/TargetAlias');

    const btn = await screen.findByRole('button', { name: 'Follow TargetAlias' });
    expect(btn).not.toBeDisabled();
    expect(screen.queryByRole('button', { name: /Follow — unavailable/i })).toBeNull();
  });

  it('renders no Follow affordance at all for a logged-out viewer, linked or not', async () => {
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    await waitFor(() => expect(screen.getByText('TargetAlias')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Follow/i })).toBeNull();
  });
});

describe('PlayerDetail — admin hint for unlinked players (c)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('shows the admin hint to a room_admin scoped to this room when the player is unlinked', async () => {
    signInAs('admin-1', { role: 'room_admin', gameRoomIds: ['room-1'] });
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    expect(await screen.findByText(/link this player's alias/i)).toBeInTheDocument();
  });

  it('shows the admin hint to a super_admin regardless of gameRoomIds', async () => {
    signInAs('admin-2', { role: 'super_admin', gameRoomIds: [] });
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    expect(await screen.findByText(/link this player's alias/i)).toBeInTheDocument();
  });

  it('does not show the admin hint when the player IS linked, even for an admin', async () => {
    signInAs('admin-3', { role: 'room_admin', gameRoomIds: ['room-1'] });
    stubFetch('target-1');

    renderAt('/rtx_pinball/players/TargetAlias');

    await waitFor(() => expect(screen.getByText('TargetAlias')).toBeInTheDocument());
    expect(screen.queryByText(/link this player's alias/i)).toBeNull();
  });

  it('does not show the admin hint to a plain player viewer', async () => {
    signInAs('viewer-3', { role: 'player', gameRoomIds: [] });
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    await waitFor(() => expect(screen.getByText('TargetAlias')).toBeInTheDocument());
    expect(screen.queryByText(/link this player's alias/i)).toBeNull();
  });

  it('does not show the admin hint to a room_admin of a DIFFERENT room (no cross-room leakage)', async () => {
    signInAs('admin-4', { role: 'room_admin', gameRoomIds: ['some-other-room'] });
    stubFetch(null);

    renderAt('/rtx_pinball/players/TargetAlias');

    await waitFor(() => expect(screen.getByText('TargetAlias')).toBeInTheDocument());
    expect(screen.queryByText(/link this player's alias/i)).toBeNull();
  });
});

/** v2.240.0 (B25) — the player's avatar and display name, and table art beside every game. */
describe('PlayerDetail — avatar and table art', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('heads the page with the avatar and display name, and puts art beside each game', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const body = url.includes('/stats/enhanced/player/')
        ? {
            ...STATS_BASE,
            discordUserId: '333333333333333333',
            displayName: 'Cy',
            avatarHash: 'cyhash',
            bestGame: 'Godzilla',
            recentScores: [{ game_name: 'Godzilla', score: 700, date: '2026-11-01T00:00:00.000Z' }],
            personalBests: [{ game_name: 'Funhouse', best_score: 5, room_rank: 1, total_players: 2, achieved_at: '2026-11-01T00:00:00.000Z' }],
            gameArt: { godzilla: '/api/catalogue-images/godzilla.png' },
          }
        : [];
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch);

    renderAt('/rtx_pinball/players/TargetAlias');

    expect(await screen.findByRole('heading', { name: 'Cy' })).toBeInTheDocument();
    expect(screen.getByText('iScored: TargetAlias')).toBeInTheDocument();
    expect(screen.getByAltText('Cy').getAttribute('src')).toContain('cyhash');
    // Best Game + Recent Scores: Godzilla's art; Personal Bests: Funhouse has none.
    expect(screen.getAllByTestId('game-art').map(img => img.getAttribute('src')))
      .toEqual(['/api/catalogue-images/godzilla.png', '/api/catalogue-images/godzilla.png']);
    expect(screen.getByTestId('game-art-fallback')).toHaveTextContent('FU');
  });
});

describe('PlayerDetail — Runs (B31.3)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  function stubRuns(play_stats: 'shown' | 'hidden') {
    const line = (over: object) => ({
      game_id: 'g1', game_name: 'Godzilla', tournament_id: 't1', tournament_name: 'Weekly', state: 'completed',
      end_date: '2026-11-05T00:00:00.000Z', image_url: null, games: 22, average: 116_200_000,
      best: 492_300_000, best_game_no: 22, finish: 1, field: 11, ...over,
    });
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      let body: unknown = [];
      if (url.includes('/stats/enhanced/player/')) body = { ...STATS_BASE, discordUserId: null };
      if (url.includes('/players/') && url.endsWith('/runs')) {
        body = {
          player: null, play_stats,
          runs: [play_stats === 'hidden' ? line({ games: null, average: null, best_game_no: null }) : line({})],
        };
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch);
  }

  it('lists the player runs with games, average, best and finish', async () => {
    stubRuns('shown');
    renderAt('/rtx_pinball/players/TargetAlias');
    expect(await screen.findByText(/22 games · avg 116\.2M · best 492\.3M \(game #22\) · 1st of 11/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Godzilla/ }).getAttribute('href')).toContain('recap=1');
  });

  it('shows only best and finish for a player who hides play stats', async () => {
    stubRuns('hidden');
    renderAt('/rtx_pinball/players/TargetAlias');
    expect(await screen.findByText('best 492.3M · 1st of 11')).toBeInTheDocument();
    expect(screen.queryByText(/\d+ games/)).toBeNull();
  });
});
