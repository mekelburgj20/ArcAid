import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import GameDetail from '../GameDetail';
import GlobalGameDetail from '../GlobalGameDetail';
import Reports from '../Reports';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ThemeProvider } from '../../components/ThemeProvider';
import { ToastProvider } from '../../components/ToastProvider';

/** D6 - editing and deleting your own comment or tip, on both game pages. */

const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signInAs(discordId: string, claims: Record<string, unknown> = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({
    discordId, username: 'Tester', avatar: null, exp, role: 'player', gameRoomIds: [], ...claims,
  })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

interface Row { id: number; owner: string | null; display_name: string; type: 'tip' | 'comment'; body: string; created_at: string; edited_at: string | null }
let rows: Row[];
let sent: Array<{ method: string; url: string; body: unknown; auth: string | undefined }>;
/** What the next PATCH or DELETE answers instead of doing it. */
let refusal: { status: number; error: string } | null;

const GAME = {
  id: 'g1', name: 'Whirlwind', display_name: null, manufacturer: 'Williams', year: 1990, type: 'pinball', subtype: null,
  platforms: [], themes: [], designers: [], players: null, image_url: null, local_image_path: null, wheel_image_path: null,
  opdb_id: null, vps_id: null, igdb_id: null, ipdb_url: null, external_url: null, description: null,
  features: [], table_authors: [], table_download_urls: [], tutorial_urls: [], rules_urls: [],
};
const STATS = { gameName: 'Whirlwind', timesPlayed: 1, avgScore: 1, uniquePlayers: 1, allTimeHigh: 1, allTimeHighPlayer: 'Ada', recentResults: [] };
const BOARD = { gameId: 'game-1', gameName: 'Whirlwind', tournamentName: 'Daily', imageUrl: null, rankings: [], gameStatus: 'ACTIVE', globalGameId: null };

/** Answers like the server: own rows keep the signed-in id, the rest are null. */
function stubServer(viewer: string | null) {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, headers: new Headers(), json: () => Promise.resolve(body) });
    // roomFetch sends a Headers object; CommentCard a plain one.
    const headers = init?.headers;
    const auth = headers instanceof Headers
      ? headers.get('Authorization') ?? undefined
      : (headers as Record<string, string> | undefined)?.Authorization;
    if (init?.method === 'PATCH' || init?.method === 'DELETE') {
      const body = init.body ? JSON.parse(init.body as string) as { body: string } : undefined;
      sent.push({ method: init.method, url, body, auth });
      if (refusal) return json({ error: refusal.error }, refusal.status);
      const id = Number(url.split('/').pop());
      if (init.method === 'DELETE') rows = rows.filter(r => r.id !== id);
      else rows = rows.map(r => r.id === id ? { ...r, body: body!.body, edited_at: '2026-12-10 18:30:00' } : r);
      return json({ success: true });
    }
    const list = /\/comments\?(?:scope=both&)?type=(tip|comment)$/.exec(url);
    if (list) {
      const key = url.startsWith('/api/global') ? 'discord_user_id' : 'user_id';
      return json(rows.filter(r => r.type === list[1]).map(({ owner, ...r }) => ({ ...r, [key]: auth && owner === viewer ? owner : null })));
    }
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
  sent = [];
  refusal = null;
  rows = [
    { id: 7, owner: 'disc-ada', display_name: 'Ada', type: 'tip', body: 'Nudge on the left ramp', created_at: '2026-12-01 12:00:00', edited_at: null },
    { id: 8, owner: 'disc-ben', display_name: 'Ben', type: 'tip', body: 'Hold the ball on the right', created_at: '2026-12-01 13:00:00', edited_at: null },
  ];
});
afterEach(() => { vi.unstubAllGlobals(); });

const wrap = (path: string, children: ReactNode) => render(
  <MemoryRouter initialEntries={[path]}>
    <ThemeProvider><ToastProvider><ViewerAuthProvider>{children}</ViewerAuthProvider></ToastProvider></ThemeProvider>
  </MemoryRouter>,
);

const pages = [
  {
    page: 'room', url: '/api/rooms/room-1/games/Whirlwind/comments/7',
    open: async () => {
      wrap('/r/games/Whirlwind', (
        <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'r', roomName: 'R' }}>
          <Routes><Route path="/:slug/games/:name" element={<GameDetail />} /></Routes>
        </RoomContext.Provider>
      ));
      fireEvent.click(await screen.findByRole('button', { name: 'Tips & Comments' }));
      await screen.findByText('Nudge on the left ramp');
    },
  },
  {
    page: 'Global', url: '/api/global/games/g1/comments/7',
    open: async () => {
      wrap('/games/g1', <Routes><Route path="/games/:globalGameId" element={<GlobalGameDetail />} /></Routes>);
      await screen.findByText('Nudge on the left ramp');
    },
  },
];

describe.each(pages)('your own tip on the $page game page', ({ open, url }) => {
  it('only your own has Edit and Delete', async () => {
    signInAs('disc-ada'); stubServer('disc-ada');
    await open();
    expect(await screen.findAllByRole('button', { name: 'Edit your tip' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Delete your tip' })).toHaveLength(1);
    expect(screen.queryByText(/^edited /)).not.toBeInTheDocument();
  });

  it('signed out, there is nothing to edit or delete', async () => {
    stubServer(null);
    await open();
    expect(screen.queryByRole('button', { name: /^(Edit|Delete) / })).not.toBeInTheDocument();
  });

  it('saves the new words in place, with no reload, and shows when it was edited', async () => {
    signInAs('disc-ada'); stubServer('disc-ada');
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit your tip' }));
    const field = screen.getByRole('textbox', { name: 'Edit your tip' });
    expect(field).toHaveFocus();
    expect(field).toHaveValue('Nudge on the left ramp');
    expect(field).toHaveAttribute('maxlength', '500');
    fireEvent.change(field, { target: { value: '  Nudge on the right ramp ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Nudge on the right ramp', { selector: 'p' })).toBeInTheDocument();
    expect(await screen.findByText(/^edited Dec 10, 2026/)).toBeInTheDocument();
    expect(sent).toEqual([{ method: 'PATCH', url, body: { body: 'Nudge on the right ramp' }, auth: expect.stringMatching(/^Bearer /) }]);
    expect(screen.getByRole('button', { name: 'Edit your tip' })).toHaveFocus();
  });

  it('cannot save an empty one, and Escape leaves the words alone', async () => {
    signInAs('disc-ada'); stubServer('disc-ada');
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit your tip' }));
    const field = screen.getByRole('textbox', { name: 'Edit your tip' });
    fireEvent.change(field, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.getByText('Nudge on the left ramp')).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('a refused edit says why and keeps what was typed', async () => {
    signInAs('disc-ada'); stubServer('disc-ada');
    refusal = { status: 403, error: 'This account is banned.' };
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit your tip' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit your tip' }), { target: { value: 'New words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This account is banned.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Edit your tip' })).toHaveValue('New words');
  });

  it('asks before deleting, then it is gone with no reload', async () => {
    signInAs('disc-ada'); stubServer('disc-ada');
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete your tip' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Nudge on the left ramp')).not.toBeInTheDocument());
    expect(sent).toMatchObject([{ method: 'DELETE', url }]);
    expect(screen.getByText('Hold the ball on the right')).toBeInTheDocument();
  });
});

describe('a room admin', () => {
  it('may delete anyone\'s but edits only their own', async () => {
    signInAs('disc-ada', { role: 'room_admin', gameRoomIds: ['room-1'] }); stubServer('disc-ada');
    await pages[0].open();
    expect(await screen.findByRole('button', { name: 'Delete this tip' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Edit your tip' })).toHaveLength(1);
  });
});

describe('a comment report whose author changed it since', () => {
  const report = (over: Record<string, unknown>) => ({
    id: 1, comment_id: 7, reporter_discord_id: 'r', reason: 'rude', created_at: '2026-12-01 12:00:00',
    resolved_at: null, resolved_by: null, resolution: null, reported_body: 'rude words', comment_body: 'rude words',
    comment_edited_at: null, comment_deleted_at: null, comment_type: 'comment', comment_display_name: 'Ann', comment_user_id: 'u',
    game_name: 'Whirlwind', game_room_id: 'room-1', room_name: 'R', room_slug: 'r', reporter_display_name: 'Cat', reporter_username: 'cat',
    ...over,
  });
  const openReports = async (row: object) => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve(url.includes('comment-reports?status=pending') ? [row] : []),
    })) as unknown as typeof fetch);
    wrap('/admin/reports', <Reports />);
    fireEvent.click(await screen.findByRole('button', { name: 'Comments' }));
    await screen.findByText('"rude words"');
  };

  it('edited: shows both the reported words and the words now, and Remove', async () => {
    await openReports(report({ comment_body: 'nice words', comment_edited_at: '2026-12-02 12:00:00' }));
    expect(screen.getByText(/Its author edited it after this report/)).toBeInTheDocument();
    expect(screen.getByText('"nice words"')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Remove/ })).toBeInTheDocument();
  });

  it('deleted by its author: keeps the reported words and says so, with nothing to remove', async () => {
    await openReports(report({ comment_body: null, comment_deleted_at: '2026-12-02 12:00:00' }));
    expect(screen.getByText(/Its author deleted it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
  });

  it('unchanged: the words once', async () => {
    await openReports(report({}));
    expect(screen.getAllByText('"rude words"')).toHaveLength(1);
    expect(screen.queryByText(/Its author/)).not.toBeInTheDocument();
  });
});
