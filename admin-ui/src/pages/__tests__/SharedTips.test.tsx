import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import GameDetail from '../GameDetail';
import GlobalGameDetail from '../GlobalGameDetail';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ThemeProvider } from '../../components/ThemeProvider';
import { ToastProvider } from '../../components/ToastProvider';
import { inCommentScope, commentKey, roomOriginText } from '../../lib/commentScope';

/**
 * C3 - tips shared between a room game page and the Global game page: the
 * Share globally box, the merged list (each tip once, tagged by origin), the
 * This room / Global / Both filter, and the room a Global tip came from.
 */

const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signInAs(discordId: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId, username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [],
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

const GAME = {
  id: 'g1', name: 'Whirlwind', display_name: null, manufacturer: 'Williams', year: 1990, type: 'pinball', subtype: null,
  platforms: [], themes: [], designers: [], players: null, image_url: null, local_image_path: null, wheel_image_path: null,
  opdb_id: null, vps_id: null, igdb_id: null, ipdb_url: null, external_url: null, description: null,
  features: [], table_authors: [], table_download_urls: [], tutorial_urls: [], rules_urls: [],
};
const STATS = { gameName: 'Whirlwind', timesPlayed: 1, avgScore: 1, uniquePlayers: 1, allTimeHigh: 1, allTimeHighPlayer: 'Ada', recentResults: [] };
const BOARD = { gameId: 'game-1', gameName: 'Whirlwind', tournamentName: 'Daily', imageUrl: null, rankings: [], gameStatus: 'ACTIVE', globalGameId: null };

/** What the room endpoint answers for `?scope=both`: each tip once, tagged. */
const ROOM_TIPS = [
  { id: 7, user_id: null, display_name: 'Ada', type: 'tip', body: 'Room only words', created_at: '2026-12-03 12:00:00', edited_at: null, origin: 'room' },
  { id: 8, user_id: null, display_name: 'Ben', type: 'tip', body: 'Shared words', created_at: '2026-12-02 12:00:00', edited_at: null, origin: 'shared' },
  { id: 8, user_id: null, display_name: 'Cy', type: 'tip', body: 'Global words', created_at: '2026-12-01 12:00:00', edited_at: null, origin: 'global', global_game_id: 'g1' },
];
const GLOBAL_TIPS = [
  { id: 21, discord_user_id: null, display_name: 'Ben', type: 'tip', body: 'Shared words', created_at: '2026-12-02 12:00:00', edited_at: null, origin: { room: { name: 'Mox Game Room', slug: 'mox' } } },
  { id: 22, discord_user_id: null, display_name: 'Di', type: 'tip', body: 'Private room words', created_at: '2026-12-02 11:00:00', edited_at: null, origin: { room: null } },
  { id: 23, discord_user_id: null, display_name: 'Cy', type: 'tip', body: 'Global words', created_at: '2026-12-01 12:00:00', edited_at: null, origin: null },
];

let posts: Array<Record<string, unknown>>;
let linked: string | null;

function stubServer() {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, headers: new Headers(), json: () => Promise.resolve(body) });
    if (init?.method === 'POST' && /\/comments$/.test(url)) {
      posts.push(JSON.parse(init.body as string));
      return json({ id: 99 }, 201);
    }
    if (url.includes('/catalogue-game')) return json({ globalGameId: linked });
    const roomList = /\/api\/rooms\/[^/]+\/games\/[^/]+\/comments\?scope=both&type=(tip|comment)$/.exec(url);
    if (roomList) return json(roomList[1] === 'tip' ? ROOM_TIPS.filter(t => linked || t.origin === 'room') : []);
    const globalList = /\/api\/global\/games\/g1\/comments\?type=(tip|comment)$/.exec(url);
    if (globalList) return json(globalList[1] === 'tip' ? GLOBAL_TIPS : []);
    if (url.startsWith('/api/global/games/g1/rating')) return json({ avg_rating: 0, rating_count: 0, user_rating: null });
    if (url.startsWith('/api/global/games/g1')) return json(GAME);
    if (url.startsWith('/api/global/scoreboard/')) return json({ data: [], total: 0, categories: [], category: null });
    if (/\/stats\/game\/[^/]+$/.test(url)) return json(STATS);
    if (url.endsWith('/leaderboard')) return json([BOARD]);
    return json([]);
  }) as unknown as typeof fetch);
}

beforeEach(() => {
  localStorage.clear();
  posts = [];
  linked = 'g1';
});
afterEach(() => { vi.unstubAllGlobals(); });

const wrap = (path: string, children: ReactNode) => render(
  <MemoryRouter initialEntries={[path]}>
    <ThemeProvider><ToastProvider><ViewerAuthProvider>{children}</ViewerAuthProvider></ToastProvider></ThemeProvider>
  </MemoryRouter>,
);

const openRoomTips = async () => {
  wrap('/r/games/Whirlwind', (
    <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'r', roomName: 'R' }}>
      <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
    </RoomContext.Provider>
  ));
  fireEvent.click(await screen.findByRole('button', { name: 'Tips & Comments' }));
  await screen.findByText('Room only words');
};

const shareBox = () => screen.queryByRole('checkbox', { name: /Share globally/ });

describe('the Share globally box on the room game page', () => {
  it('is ticked by default for a signed-in player, and the post says so', async () => {
    signInAs('disc-ada'); stubServer();
    await openRoomTips();
    await waitFor(() => expect(shareBox()).toBeInTheDocument());
    expect(shareBox()).toBeChecked();
    fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByPlaceholderText('Leave a comment...'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ body: 'hello', share_globally: true });
  });

  it('unticked, the post stays in the room', async () => {
    signInAs('disc-ada'); stubServer();
    await openRoomTips();
    await waitFor(() => expect(shareBox()).toBeInTheDocument());
    fireEvent.click(shareBox()!);
    expect(shareBox()).not.toBeChecked();
    fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByPlaceholderText('Leave a comment...'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ share_globally: false });
  });

  it('a guest has no form and no box', async () => {
    stubServer();
    await openRoomTips();
    expect(shareBox()).not.toBeInTheDocument();
    expect(screen.getByText(/to leave tips and comments/)).toBeInTheDocument();
  });

  it('a room game with no catalogue link has no box and no filter: room only', async () => {
    linked = null;
    signInAs('disc-ada'); stubServer();
    await openRoomTips();
    expect(screen.getByPlaceholderText('Your name')).toBeInTheDocument();
    expect(shareBox()).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Both' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Your name'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByPlaceholderText('Leave a comment...'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ share_globally: false });
  });
});

describe('the merged list on the room game page', () => {
  it('shows each tip once, tagged by where it came from (room tips plain)', async () => {
    stubServer();
    await openRoomTips();
    await screen.findByText('Global words');
    expect(screen.getAllByText('Shared words')).toHaveLength(1);
    const card = (text: string) => screen.getByText(text).closest('div.bg-surface') as HTMLElement;
    expect(within(card('Shared words')).getByText('Shared')).toBeInTheDocument();
    expect(within(card('Global words')).getByText('From the Global page')).toBeInTheDocument();
    expect(within(card('Room only words')).queryByText(/^(Shared|From the Global page)$/)).not.toBeInTheDocument();
  });

  it('filters by This room, Global and Both (Both by default)', async () => {
    stubServer();
    await openRoomTips();
    await screen.findByText('Global words');
    expect(screen.getByRole('tab', { name: 'Both' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: 'This room' }));
    expect(screen.getByText('Room only words')).toBeInTheDocument();
    expect(screen.getByText('Shared words')).toBeInTheDocument();
    expect(screen.queryByText('Global words')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Global' }));
    expect(screen.queryByText('Room only words')).not.toBeInTheDocument();
    expect(screen.getByText('Shared words')).toBeInTheDocument();
    expect(screen.getByText('Global words')).toBeInTheDocument();
    expect(screen.getByText('No comments on the Global page for this game yet.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Both' }));
    expect(screen.getByText('Room only words')).toBeInTheDocument();
  });

  it('a Global tip is not reported from the room page; a room tip is', async () => {
    signInAs('disc-zed'); stubServer();
    await openRoomTips();
    await screen.findByText('Global words');
    const card = (text: string) => screen.getByText(text).closest('div.bg-surface') as HTMLElement;
    expect(within(card('Room only words')).getByRole('button', { name: 'Report this tip' })).toBeInTheDocument();
    expect(within(card('Global words')).queryByRole('button', { name: 'Report this tip' })).not.toBeInTheDocument();
  });
});

describe('the Global game page', () => {
  it('names the room a shared tip came from, and never a private one', async () => {
    stubServer();
    wrap('/games/g1', <Routes><Route path="/games/:globalGameId" element={<GlobalGameDetail />} /></Routes>);
    await screen.findByText('Shared words');
    const card = (text: string) => screen.getByText(text).closest('div.bg-surface') as HTMLElement;
    const link = within(card('Shared words')).getByRole('link', { name: 'From Mox Game Room' });
    expect(link).toHaveAttribute('href', '/mox');
    expect(within(card('Private room words')).getByText('From a room')).toBeInTheDocument();
    expect(within(card('Global words')).queryByText(/^From /)).not.toBeInTheDocument();
  });
});

describe('commentScope', () => {
  it('This room = written here; Global = what the Global page shows; Both = all', () => {
    expect(['room', 'shared', 'global'].filter(o => inCommentScope(o as never, 'room'))).toEqual(['room', 'shared']);
    expect(['room', 'shared', 'global'].filter(o => inCommentScope(o as never, 'global'))).toEqual(['shared', 'global']);
    expect(['room', 'shared', 'global'].filter(o => inCommentScope(o as never, 'both'))).toEqual(['room', 'shared', 'global']);
    expect(inCommentScope(undefined, 'room')).toBe(true);
  });

  it('keys a room row and a Global row of the same id apart, and tags only the two that came from elsewhere', () => {
    expect(commentKey({ id: 8, origin: 'shared' })).not.toBe(commentKey({ id: 8, origin: 'global' }));
    expect(roomOriginText('room')).toBeNull();
    expect(roomOriginText('shared')).toBe('Shared');
    expect(roomOriginText('global')).toBe('From the Global page');
  });
});
