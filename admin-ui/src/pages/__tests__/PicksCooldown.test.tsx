import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Picks from '../Picks';
import PickExceptions from '../PickExceptions';
import GameStates from '../GameStates';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';

/**
 * A6: a game in cooldown can be queued to wait, and (where the host takes
 * requests) an exception asked for; admins answer on Pick exceptions or allow
 * a waiting pick from Game States.
 */

const ROOM_ID = 'room-1';
const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

type Body = Record<string, unknown>;
interface Post { url: string; body: Body | null }
/** Routes are matched in order, GETs by the first string the url contains. */
function stub(gets: Array<[string, unknown]>, onPost: (p: Post) => [number, Body]) {
  const posts: Post[] = [];
  const answer = (status: number, body: unknown) =>
    Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') });
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') {
      const p = { url, body: init?.body ? JSON.parse(String(init.body)) as Body : null };
      posts.push(p);
      return answer(...onPost(p));
    }
    return answer(200, gets.find(([part]) => url.includes(part))?.[1] ?? []);
  }) as unknown as typeof fetch);
  return posts;
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('the Picks page', () => {
  const entry = (name: string, daysUntilAvailable: number) => ({
    name, available: daysUntilAvailable === 0, daysUntilAvailable, lastPlayedDate: null, lastEndDate: null, lastStatus: null,
    winnerName: null, winnerScore: null, allTimeHigh: null, allTimeHighPlayer: null,
  });
  const held = (over: object = {}) => ({
    id: 'q-1', game_name: 'Firepower', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 1,
    held: true, daysUntilAvailable: 7, exception: { state: 'none', canAsk: true }, ...over,
  });

  function open(slug: string, opts: { exceptionsOn?: boolean; queued?: object[]; onPost?: (p: Post) => [number, Body] } = {}) {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({ discordId: '123', username: 'Tester', avatar: null, exp })}.sig`);
    localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: '123', username: 'Tester', avatar: null }));
    const t = { id: 't-1', name: 'Daily Grind', type: 'DG', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}', cooldown_overrides_enabled: opts.exceptionsOn ?? true };
    const posts = stub([
      ['/api/portal', { id: ROOM_ID, roomId: ROOM_ID, slug, name: 'RTX Pinball', pick_award_enabled: true }],
      ['/pick-alerts', { pendingPickCount: 0, emptyQueue: [], ineligible: [], count: 0, urgent: false }],
      ['/pick-status', { pendingPicks: [], queuedGames: opts.queued ?? [], tournaments: [t], pickAwardEnabled: true }],
      ['/game-availability', { tournament: t, eligibilityDays: 10, games: [entry('Firepower', 7), entry('Medieval Madness', 0)] }],
      ['/tournaments', [t]],
    ], opts.onPost ?? (() => [200, { status: 'waiting', gameName: 'Firepower', tournamentName: 'Daily Grind', daysLeft: 7, asked: true, askError: null }]));
    render(
      <MemoryRouter initialEntries={[`/${slug}/picks`]}>
        <ToastProvider><ViewerAuthProvider><Routes><Route path="/:slug/picks" element={<Picks />} /></Routes></ViewerAuthProvider></ToastProvider>
      </MemoryRouter>,
    );
    return posts;
  }
  const waitButton = async () => (await screen.findAllByRole('button', { name: 'Queue Firepower and wait for its cooldown' }))[0]!;

  it('offers to wait or to also ask, and posts the choice', async () => {
    const posts = open('cd_ask');
    fireEvent.click(await waitButton());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('It can play again in 7 days');
    expect(within(dialog).getByRole('button', { name: 'Queue and wait' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Queue and ask for an exception' }));
    await waitFor(() => expect(posts[0]?.body).toEqual({ tournamentId: 't-1', gameName: 'Firepower', onCooldown: 'ask' }));
    expect(await screen.findByText(/waits for its cooldown \(7 days left\)\. The room's admins have your request\./)).toBeInTheDocument();
  });

  it('only waits where the host takes no requests', async () => {
    const posts = open('cd_off', { exceptionsOn: false });
    fireEvent.click(await waitButton());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).not.toHaveTextContent('exception');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Queue and wait' }));
    await waitFor(() => expect(posts[0]?.body).toMatchObject({ onCooldown: 'wait' }));
  });

  it('a game the list still had as available: the refusal opens the same choice', async () => {
    const posts = open('cd_late', { onPost: () => [400, { error: 'in cooldown', code: 'COOLDOWN', daysLeft: 3, canAsk: true }] });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Pick Medieval Madness' }))[0]!);
    const dialogs = await screen.findByRole('dialog');
    fireEvent.click(within(dialogs).getAllByRole('button').find(b => /queue|pick|confirm/i.test(b.textContent ?? '') && !/cancel/i.test(b.textContent ?? ''))!);
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('It can play again in 3 days'));
    expect(posts).toHaveLength(1);
  });

  it('a waiting pick can be asked for, and each state says what happens next', async () => {
    const posts = open('cd_row', {
      queued: [
        held(),
        held({ id: 'q-2', game_name: 'Gorgar', exception: { state: 'pending', canAsk: false } }),
        held({ id: 'q-3', game_name: 'Taxi', exception: { state: 'denied', canAsk: false } }),
        held({ id: 'q-4', game_name: 'Fathom', exception: { state: 'allowed', canAsk: false } }),
        held({ id: 'q-5', game_name: 'Centaur', daysUntilAvailable: 0, exception: null }),
      ],
      onPost: () => [200, { success: true }],
    });
    expect(await screen.findByTestId('picks-hold-chip-q-1')).toHaveTextContent('On hold: cooldown, 7 days left. It keeps its place');
    expect(screen.getByTestId('picks-hold-chip-q-2')).toHaveTextContent('You asked for an exception');
    expect(screen.getByTestId('picks-hold-chip-q-3')).toHaveTextContent('did not allow an exception');
    expect(screen.getByTestId('picks-hold-chip-q-4')).toHaveTextContent('Allowed once by an admin. It plays at your next turn.');
    expect(screen.getByTestId('picks-hold-chip-q-5')).toHaveTextContent('Its cooldown is over');
    const asks = screen.getAllByRole('button', { name: /^Ask for an exception/ });
    expect(asks).toHaveLength(1);
    fireEvent.click(asks[0]!);
    await waitFor(() => expect(posts[0]?.url).toBe(`/api/rooms/${ROOM_ID}/queue/q-1/ask-exception`));
  });
});

const admin = (page: React.ReactNode) => render(
  <MemoryRouter>
    <ToastProvider>
      <RoomContext.Provider value={{ roomId: ROOM_ID, roomSlug: 'test-room', roomName: 'Test Room' }}>{page}</RoomContext.Provider>
    </ToastProvider>
  </MemoryRouter>,
);

describe('Pick exceptions', () => {
  const REQUEST = {
    id: 'r-1', gameName: 'Firepower', tournamentName: 'Daily Grind', playerName: 'Rival', daysLeft: 1,
    requestedAt: new Date().toISOString(), closesAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  };

  it('names the player, the tournament and the days left, and posts the answer', async () => {
    const posts = stub([['/admin/pick-exceptions', { requests: [REQUEST] }]], () => [200, { started: false }]);
    admin(<PickExceptions />);
    const row = await screen.findByTestId('pick-exception-r-1');
    expect(row).toHaveTextContent('Rival asks, for Daily Grind');
    expect(row).toHaveTextContent('Cooldown: 1 day left');
    fireEvent.click(screen.getByRole('button', { name: 'Allow Firepower once' }));
    await waitFor(() => expect(posts).toEqual([{ url: `/api/rooms/${ROOM_ID}/admin/pick-exceptions/r-1/decide`, body: { decision: 'allow' } }]));
    expect(await screen.findByText(/Allowed once\. Firepower plays at their next turn\./)).toBeInTheDocument();
  });

  it('tells the second admin who decided', async () => {
    stub([['/admin/pick-exceptions', { requests: [REQUEST] }]], () => [409, { error: 'Boss already allowed this request.', code: 'ALREADY_DECIDED' }]);
    admin(<PickExceptions />);
    fireEvent.click(await screen.findByRole('button', { name: 'Deny Firepower' }));
    expect(await screen.findByText('Boss already allowed this request.')).toBeInTheDocument();
  });

  it('says so when nothing waits', async () => {
    stub([['/admin/pick-exceptions', { requests: [] }]], () => [200, {}]);
    admin(<PickExceptions />);
    expect(await screen.findByText('No requests waiting')).toBeInTheDocument();
  });
});

describe('Game States', () => {
  const row = (over: object) => ({
    id: 'g-1', name: 'Firepower', status: 'QUEUED', iscored_id: null, picker_discord_id: '1', picker_name: 'Rival', picker_type: null,
    picker_designated_at: null, reminder_count: 0, won_game_id: null, start_date: null, end_date: null, queue_order: 1, style_id: null,
    tournament_name: 'Daily Grind', tournament_type: 'DG', tournament_id: 't-1',
    queue_held_at: '2026-12-10T00:00:00Z', cooldown_override_granted_at: null, cooldown_overrides_enabled: 1, ...over,
  });

  it('allows a waiting pick once, only where the host allows exceptions', async () => {
    const posts = stub([['/admin/game-states', [
      row({}), row({ id: 'g-2', name: 'Gorgar', cooldown_overrides_enabled: 0 }),
      row({ id: 'g-3', name: 'Taxi', cooldown_override_granted_at: '2026-12-11T00:00:00Z' }),
    ]]], () => [200, { started: false }]);
    admin(<GameStates />);
    expect(await screen.findByText('Allowed once, plays at their next turn')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Allow once' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    const heading = await screen.findByText('Allow once: Firepower');
    const box = heading.closest('[role="dialog"], .fixed') as HTMLElement;
    fireEvent.click(within(box).getAllByRole('button').find(b => !/cancel|close/i.test(`${b.textContent}${b.getAttribute('aria-label') ?? ''}`))!);
    await waitFor(() => expect(posts[0]?.url).toBe(`/api/rooms/${ROOM_ID}/admin/queued-picks/g-1/allow-once`));
  });
});
