import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Standings from '../Standings';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ToastProvider } from '../../components/ToastProvider';
import { resetFollowingForTests } from '../../lib/followingStore';
import { loadRealDialog } from '../../test/dialogTestUtils';
import { pointsArithmetic, tablesCounted } from '../../lib/standings';
import { readStandingsView, withStandingsView } from '../../lib/boardView';

// B32.2 - the Global Standings page: what it asks for, its rows, the breakdown and its states.

const ME = '100000000000000001';
const LEON = '100000000000000002';
const row = (user_id: string, name: string, place: number, points: number, extra: object = {}) => ({
  user_id, name, avatar_hash: null, avatar_url: null, place, points, tables_counted: 2, tables_played: 2, is_me: user_id === ME, ...extra,
});
const LEON_ROW = row(LEON, 'Leon', 1, 1480, { tables_counted: 20, tables_played: 34 });
const MY_ROW = row(ME, 'Wizard', 7, 90);
const TABLE = {
  global_game_id: 'g1', name: 'Medieval Madness', manufacturer: 'Williams', year: 1997, category: 'simulation',
  rank: 3, field: 40, score: 5, level_or_behind: 38, divisor: 40, points: 95, counts: true,
};

const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signIn() {
  const token = `${b64url({ alg: 'none' })}.${b64url({ discordId: ME, username: 'Wizard', avatar: null, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  localStorage.setItem('arcaid_player_token', token);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: ME, username: 'Wizard', avatar: null }));
}

let asked: string[] = [];
let page: { status: number; body: unknown };
let breakdown: unknown;
let follows: Array<{ friend_user_id: string }>;
function Where() { return <output data-testid="where">{useLocation().search}</output>; }
function open(url = '/standings') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ToastProvider><ViewerAuthProvider><Standings /><Where /></ViewerAuthProvider></ToastProvider>
    </MemoryRouter>,
  );
}
const lastList = () => asked.filter(u => u.startsWith('/api/global/standings?')).at(-1)!;

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  localStorage.clear();
  resetFollowingForTests();
  asked = [];
  follows = [];
  page = { status: 200, body: { data: [LEON_ROW, MY_ROW], me: null, total: 2, hasMore: false } };
  breakdown = {
    player: { user_id: LEON, name: 'Leon', avatar_hash: null, avatar_url: null },
    standing: { place: 1, players: 2, points: 95, tables_counted: 1, tables_played: 1 }, best_tables: 20, tables: [TABLE],
  };
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    asked.push(String(input));
    const answer = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, headers: new Headers(), json: () => Promise.resolve(body) });
    if (input.startsWith('/api/global/standings/players/')) return answer(breakdown);
    if (input.startsWith('/api/global/standings')) return answer(page.body, page.status);
    if (input.startsWith('/api/me/friends')) return answer(follows);
    return answer({});
  }) as unknown as typeof fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('the view in the URL', () => {
  it('reads unknown values as the defaults and leaves the defaults out', () => {
    expect(readStandingsView(new URLSearchParams('view=best&category=pinball&window=decade'))).toEqual({
      window: 'all', slice: 'everyone', scores: 'all', category: 'all',
    });
    const view = { window: 'month', slice: 'friends', scores: 'witness', category: 'simulation' } as const;
    expect(readStandingsView(withStandingsView('', view))).toEqual(view);
    expect(withStandingsView('view=witness&category=real&keep=1', { ...view, window: 'all', slice: 'everyone', scores: 'all', category: 'all' }).toString()).toBe('keep=1');
  });
});

describe('the words', () => {
  it('shows the arithmetic, and the floor when it applies', () => {
    expect(pointsArithmetic(TABLE)).toBe('38 of 40 players level or behind: 100 × 38 ÷ 40 = 95');
    expect(pointsArithmetic({ level_or_behind: 1, field: 1, divisor: 10, points: 10 }))
      .toBe('1 of 1 player level or behind: 100 × 1 ÷ 10 = 10 (under 10 players counts as 10)');
  });
  it('counts tables', () => {
    expect(tablesCounted({ tables_counted: 1, tables_played: 1 })).toBe('1 table');
    expect(tablesCounted({ tables_counted: 20, tables_played: 34 })).toBe('20 of 34 tables');
  });
});

describe('Standings', () => {
  it('lists the players with place, points and how many tables count', async () => {
    open();
    const list = await screen.findByRole('list', { name: 'Global Standings' });
    const first = within(list).getAllByRole('listitem')[0]!;
    expect(first).toHaveTextContent('1');
    expect(first).toHaveTextContent('Leon');
    expect(first).toHaveTextContent('20 of 34 tables');
    expect(first).toHaveTextContent('1,480 pts');
    expect(screen.getByText('Months and years run on UTC.')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: /Follow/ })).toBeNull(); // signed out
    expect(screen.getByText('Log in to see where you stand.')).toBeInTheDocument();
  });

  it('puts each choice in the URL and asks for it', async () => {
    open('/standings?window=month');
    await screen.findByText('Leon');
    expect(lastList()).toContain('window=month');
    fireEvent.click(screen.getByRole('tab', { name: 'Witness only' }));
    await waitFor(() => expect(lastList()).toContain('view=witness'));
    fireEvent.click(screen.getByRole('button', { name: 'Simulation' }));
    await waitFor(() => expect(lastList()).toContain('category=simulation'));
    expect(lastList()).toContain('window=month');
    expect(screen.getByTestId('where')).toHaveTextContent('window=month&view=witness&category=simulation');
  });

  it('shows the viewer their own place even when it is off the page, and Follow on the others', async () => {
    signIn();
    page.body = { data: [LEON_ROW], me: MY_ROW, total: 90, hasMore: true };
    open();
    const mine = await screen.findByRole('list', { name: 'Your place' });
    expect(mine).toHaveTextContent('7');
    expect(mine).toHaveTextContent('You · 2 tables');
    expect(await screen.findByRole('button', { name: 'Follow Leon' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show more players' })).toBeInTheDocument();
  });

  it('adds the next page under this one, a player only once', async () => {
    page.body = { data: [LEON_ROW], me: null, total: 2, hasMore: true };
    open();
    await screen.findByText('Leon');
    page.body = { data: [LEON_ROW, MY_ROW], me: null, total: 2, hasMore: false };
    fireEvent.click(screen.getByRole('button', { name: 'Show more players' }));
    await screen.findByText('Wizard');
    expect(lastList()).toContain('offset=1');
    expect(screen.getAllByText('Leon')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Show more players' })).toBeNull();
  });

  it('a row opens where the points come from, and the table links to its board in the same window', async () => {
    open('/standings?window=year');
    fireEvent.click(await screen.findByRole('button', { name: 'Leon' }));
    // The dialog's stand-in is replaced when its chunk arrives, so take the element once the content is in.
    const link = await screen.findByRole('link', { name: 'Medieval Madness' });
    const dialog = screen.getByRole('dialog');
    expect(link).toHaveAttribute('href', '/games/g1?category=simulation&window=year');
    expect(dialog).toHaveTextContent('Simulation · 3rd of 40');
    expect(dialog).toHaveTextContent('38 of 40 players level or behind: 100 × 38 ÷ 40 = 95');
    expect(dialog).not.toHaveTextContent('not verified');
    expect(asked.at(-1)).toBe(`/api/global/standings/players/${LEON}?window=year`);
  });

  it('tells a player why their own score is not in Witness only, without accusing them', async () => {
    signIn();
    page.body = { data: [], me: null, total: 0, hasMore: false };
    breakdown = {
      player: { user_id: ME, name: 'Wizard', avatar_hash: null, avatar_url: null }, standing: null, best_tables: 20, tables: [],
      not_verified: [{ global_game_id: 'g1', name: 'Twilight Zone', category: 'simulation', score: 900, reasons: ['tilt sensitivity 10 is below the minimum 300'] }],
    };
    open('/standings?view=witness');
    fireEvent.click(await screen.findByRole('button', { name: 'See why' }));
    expect(await screen.findByText('Twilight Zone')).toBeInTheDocument();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('tilt sensitivity 10 is below the minimum 300');
    expect(dialog.textContent).not.toMatch(/cheat/i);
  });

  it('keeps the explainer closed until it is asked for', async () => {
    open();
    const summary = screen.getByText('How Arcaid Points work');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(/First place on a table only 3 people have played earns 30/)).toBeInTheDocument();
    await screen.findByText('Leon');
  });

  it('offers the way in when a signed-out visitor picks Friends', async () => {
    open('/standings?slice=friends');
    expect(await screen.findByText('Log in to see a board of just you and the players you follow.')).toBeInTheDocument();
    expect(lastList()).not.toContain('slice');
    expect(screen.queryByText('Log in to see where you stand.')).toBeNull();
  });

  describe('when there is nothing to show', () => {
    beforeEach(() => { page.body = { data: [], me: null, total: 0, hasMore: false }; });

    it.each([
      ['real', 'No machine recording for real machines yet'],
      ['arcade_style', 'No machine recording for Pinball FX yet'],
      ['video', 'No machine recording for video games yet'],
    ])('says a %s table has no machine recording, and shows All scores', async (category, title) => {
      open(`/standings?view=witness&category=${category}`);
      expect(await screen.findByText(title)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Show All scores' }));
      await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`?category=${category}`));
    });

    it('names the window, and the friends who are missing', async () => {
      open('/standings?window=month');
      expect(await screen.findByText('No scores this month yet')).toBeInTheDocument();
    });

    it('says a viewer follows no one yet', async () => {
      signIn();
      open('/standings?slice=friends');
      expect(await screen.findByText("You're not following anyone yet")).toBeInTheDocument();
    });

    it('never calls a failed load empty', async () => {
      page.status = 500;
      open();
      expect(await screen.findByText("Couldn't load the standings")).toBeInTheDocument();
      expect(screen.queryByText(/No scores/)).toBeNull();
    });
  });
});
