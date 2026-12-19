import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import GlobalGameDetail from '../GlobalGameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ThemeProvider } from '../../components/ThemeProvider';

/**
 * B38 (v2.304.3) — a room page's "Global scoreboard" link opens the whole
 * Global board, and the room filter names every room it can filter to.
 *
 * Owner 2026-12-04: the link from Mox's Game Room's Spider-Man page
 * (`/games/:id?from=mox_s_game_room`) showed Mox's 4 players under a select
 * reading "All rooms (global)"; the game's Global board has 23. The page
 * defaulted to the from-room, and Mox's is unlisted, so `GET /api/rooms` gave
 * the select no option for it and it showed its first.
 */

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signIn() {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId: 'u1', username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [],
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: 'u1', username: 'Tester', avatar: null }));
}

const GAME = {
  id: 'g1', name: 'Spider-Man (Vault Edition)', display_name: null, manufacturer: 'Stern', year: 2016,
  type: 'pinball', subtype: null, platforms: ['vpx'], themes: [], designers: [], players: null,
  image_url: null, local_image_path: null, wheel_image_path: null, opdb_id: null, vps_id: null,
  igdb_id: null, ipdb_url: null, external_url: null, description: null, features: [],
  table_authors: [], table_download_urls: [], tutorial_urls: [], rules_urls: [],
};

function entry(name: string, score: number, rank: number, roomSlug: string | null) {
  return {
    rank, discord_user_id: `d-${name}`, iscored_username: name, display_name: null, score,
    photo_url: null, submitted_at: '2026-12-04T00:00:00.000Z', origin_type: roomSlug ? 'game_room' : 'global',
    origin_game_room_id: null, origin_room_name: null, origin_room_slug: roomSlug,
    origin_room_logo_url: null, origin_room_short_tag: null, avatar_hash: null,
    score_id: `s-${name}`, platform: null, engine: 'vpx', device: 'atgames', player_key: `k-${name}`,
  };
}

/** The whole board, and Mox's share of it (what `?scope=r-mox` answers). */
const ALL = [entry('Wyo', 656548380, 1, 'rtx_pinball'), entry('mekelburgj', 84409610, 2, 'mox_s_game_room')];
const MOX_ONLY = [entry('mekelburgj', 84409610, 1, 'mox_s_game_room')];

let boardScopes: string[] = [];

function mockFetch() {
  const fetchMock = vi.fn((url: string) => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/api/global/scoreboard/')) {
      const scope = new URL(url, 'http://x').searchParams.get('scope') ?? '';
      boardScopes.push(scope);
      const data = scope === 'r-mox' ? MOX_ONLY : ALL;
      return ok({ game: GAME, categories: [{ category: 'simulation', score_count: data.length }], category: 'simulation', data, total: data.length, hasMore: false });
    }
    if (url.startsWith('/api/portal')) {
      return ok({ id: 'r-mox', roomId: 'r-mox', slug: 'mox_s_game_room', name: "Mox's Game Room" });
    }
    if (url.startsWith('/api/rooms/r-mox/scoreboard-config')) return ok({});
    // Listed rooms only: Mox's is unlisted.
    if (url === '/api/rooms') return ok([{ id: 'r-rtx', slug: 'rtx_pinball', name: 'RTX Pinball', is_public: true }]);
    if (url === '/api/me/rooms') {
      return ok([{ roomId: 'r-mox', slug: 'mox_s_game_room', name: "Mox's Game Room", logoUrl: null, joinedAt: '2026-01-01', source: 'self_join', lastActivityAt: null }]);
    }
    if (url.startsWith('/api/global/games/g1/rating')) return ok({ avg_rating: 0, rating_count: 0, user_rating: null });
    if (url.startsWith('/api/global/games/g1/comments')) return ok([]);
    if (url.startsWith('/api/global/games/g1')) return ok(GAME);
    return ok([]);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
}

function renderDetail(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/games/g1${search}`]}>
      <ThemeProvider>
        <ViewerAuthProvider>
          <Routes>
            <Route path="/games/:globalGameId" element={<GlobalGameDetail />} />
          </Routes>
        </ViewerAuthProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

const select = () => screen.getByRole('combobox', { name: 'Show scores from' }) as HTMLSelectElement;

describe('GlobalGameDetail — room filter (B38)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    boardScopes = [];
    document.documentElement.className = '';
    mockFetch();
  });

  it('opens on the whole Global board when linked from an unlisted room', async () => {
    renderDetail('?from=mox_s_game_room');

    // The room the viewer came from is a choice the select can name...
    await screen.findByRole('option', { name: "Mox's Game Room" });
    await screen.findByText('Wyo');
    // ...but the board is not filtered to it, and the label tells the truth.
    expect(select().value).toBe('global');
    expect(boardScopes.length).toBeGreaterThan(0);
    expect(boardScopes.every(s => s === 'global')).toBe(true);
  });

  it('filters to the room when picked, and the select names it', async () => {
    renderDetail('?from=mox_s_game_room');
    await screen.findByRole('option', { name: "Mox's Game Room" });
    await screen.findByText('Wyo');

    fireEvent.change(select(), { target: { value: 'r-mox' } });
    await waitFor(() => expect(boardScopes).toContain('r-mox'));
    await waitFor(() => expect(screen.queryByText('Wyo')).not.toBeInTheDocument());
    expect(select().value).toBe('r-mox');

    fireEvent.change(select(), { target: { value: 'global' } });
    await screen.findByText('Wyo');
    expect(select().value).toBe('global');
  });

  it("lists the viewer's own unlisted room under Your rooms, and a ?room= link to it works", async () => {
    signIn();
    renderDetail('?room=mox_s_game_room');

    const option = await screen.findByRole('option', { name: "Mox's Game Room" });
    expect(option.closest('optgroup')).toHaveAttribute('label', 'Your rooms');
    await waitFor(() => expect(select().value).toBe('r-mox'));
    await waitFor(() => expect(boardScopes).toContain('r-mox'));
    await waitFor(() => expect(screen.queryByText('Wyo')).not.toBeInTheDocument());
    // An approval room answers members only, so the read must say who is asking.
    const reads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('scope=r-mox'));
    expect(new Headers(reads[reads.length - 1][1]?.headers).get('Authorization')).toMatch(/^Bearer ./);
  });

  it('still reads the old ?room=global link as All rooms', async () => {
    renderDetail('?from=mox_s_game_room&room=global');
    await screen.findByText('Wyo');
    expect(select().value).toBe('global');
    expect(boardScopes.every(s => s === 'global')).toBe(true);
  });
});
