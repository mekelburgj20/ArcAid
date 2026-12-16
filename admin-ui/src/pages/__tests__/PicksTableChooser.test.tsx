import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Picks from '../Picks';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ToastProvider } from '../../components/ToastProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * A51.4: the game pop-up lists the game's VPS tables (each opens to its
 * picture, authors, features, note, download page and "Pick this table");
 * Pick on a game with two or more tables opens the table chooser, which sends
 * the chosen `vpsTableId` (or none for "Any of these is fine"); a game with
 * one table goes straight to the Pick window; the queue names each pick's
 * table; and tables are fetched only when a game needs them.
 */

const ROOM_ID = 'room-1';

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signIn() {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${b64url({ alg: 'none' })}.${b64url({ discordId: '123', username: 'Tester', avatar: null, exp })}.sig`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: '123', username: 'Tester', avatar: null }));
}

const game = (name: string, id: string, extra: object = {}) => ({
  name, available: true, daysUntilAvailable: 0, lastPlayedDate: null, lastEndDate: null, lastStatus: null,
  winnerName: null, winnerScore: null, allTimeHigh: null, allTimeHighPlayer: null,
  manufacturer: 'Williams', year: 1984, global_game_id: id, owner_count: 0, ...extra,
});

const GAMES = [
  game('Space Shuttle', 'gg-ss', { owner_count: 3, avg_rating: 4.1, rating_count: 4, allTimeHigh: 2118460, allTimeHighPlayer: 'PinballWiz' }),
  game('Big Trouble in Little China', 'gg-bt', { manufacturer: 'Original', year: 2020 }),
  game('Pool Sharks', 'gg-ps', { manufacturer: 'Bally', year: 1990 }),
];

const vt = (id: string, version: string, authors: string[], extra: object = {}) => ({
  vpsTableId: id, name: null, authors, version, tableFormat: 'VPX', features: [], updatedAt: '2026-05-06T00:00:00.000Z',
  imageUrl: `/api/global/tables/${id}/image`, note: null, downloadUrls: [], downloadHost: null, ...extra,
});

const TABLES: Record<string, object[]> = {
  'gg-ss': [
    vt('t5a', '2.0', ['Bord', 'Rothbauerw'], {
      features: ['VR', 'Hybrid'], note: 'VR room included',
      downloadUrls: ['https://vpuniverse.com/files/file/5a'], downloadHost: 'vpuniverse.com',
    }),
    vt('t5b', '1.2', ['UnclePaulie', 'Bord', 'Rothbauerw', 'Sixtoe'], { imageUrl: null }),
    vt('t5c', '1.1', ['Pinball58']),
  ],
  'gg-bt': [vt('t3a', '1.1', ['Viktor Lopez'])],
  'gg-ps': [vt('t4a', '7.0', ['JPSalas', 'Kiwi']), vt('t4b', '2.0', ['Ext2k', 'JPSalas'])],
};

const META = { manufacturer: 'Williams', year: 1984, platforms: ['vpx'], subtype: 'SS', players: 4, designers: ['Barry Oursler'], themes: ['Outer Space'], features: ['has_backglass'], wheel_image_path: 'x.png' };

const TOURNAMENTS = [{ id: 't-1', name: 'Daily Grind', type: 'DG', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}' }];

const WEEKLY = { id: 't-2', name: 'Weekly Grind', type: 'WG', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}' };

function stubFetch(queuedGames: object[] = [], opts: {
  tournaments?: typeof TOURNAMENTS;
  /** Game ids whose tables answer only when the test releases them. */
  holdTables?: Record<string, Promise<void>>;
} = {}) {
  const tournaments = opts.tournaments ?? TOURNAMENTS;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const j = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/api/portal')) return j({ id: ROOM_ID, roomId: ROOM_ID, slug: 'tbl_room', name: 'Demo Room', pick_award_enabled: true });
    const tables = url.match(/^\/api\/global\/games\/([^/]+)\/tables$/);
    if (tables) {
      const body = { gameId: tables[1], vpsGameId: 'v', hasRom: true, tables: TABLES[tables[1]!] ?? [] };
      const hold = opts.holdTables?.[tables[1]!];
      return hold ? hold.then(() => j(body)) : j(body);
    }
    if (url.startsWith('/api/global/games/')) return j(META);
    if (url.includes('/pick-alerts')) return j({ pendingPickCount: 0, emptyQueue: [], ineligible: [], count: 0, urgent: false });
    if (url.includes('/pick-status')) {
      return j({ pendingPicks: [], queuedGames, queueMax: 30, tournaments: tournaments.map(t => ({ ...t, nextRotationAt: null })) });
    }
    const avail = url.match(/game-availability\/(t-\d)/);
    if (avail) return j({ tournament: tournaments.find(t => t.id === avail[1]) ?? tournaments[0], eligibilityDays: 7, games: GAMES });
    if (url.includes('/pick-game') && init?.method === 'POST') return j({ status: 'queued', gameName: 'Space Shuttle', tournamentName: 'Daily Grind' });
    if (url.includes('/pick-disposition')) return j({ disposition: null });
    if (url.includes('/tournaments')) return j(tournaments);
    return j([]);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

function renderPicks() {
  return render(
    <MemoryRouter initialEntries={['/tbl_room/picks']}>
      <ToastProvider>
        <ViewerAuthProvider>
          <Routes>
            <Route path="/:slug/picks" element={<Picks />} />
          </Routes>
        </ViewerAuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

const pickBody = (fetchMock: ReturnType<typeof stubFetch>) => {
  const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/pick-game'));
  return post ? JSON.parse(String((post[1] as RequestInit).body)) : null;
};
const tableCalls = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.map(c => String(c[0])).filter(u => /^\/api\/global\/games\/[^/]+\/tables$/.test(u));

async function openPopup(name: string) {
  const [title] = await screen.findAllByRole('link', { name });
  fireEvent.click(title!);
  await waitForRealDialog();
  return screen.getByRole('dialog', { name });
}

describe('Picks: game pop-up, table chooser and the queue\'s table (A51.4)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('fetches no game\'s tables on page load', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();
    await screen.findAllByRole('link', { name: 'Space Shuttle' });
    await waitFor(() => expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/pick-alerts'))).toBe(true));
    expect(tableCalls(fetchMock)).toEqual([]);
  });

  it('the hover card opens from the name and a click on it opens the pop-up, on this page', async () => {
    signIn();
    stubFetch();
    renderPicks();
    const [name] = await screen.findAllByRole('link', { name: 'Space Shuttle' });
    fireEvent.mouseEnter(name!);
    const card = await screen.findByTestId('picks-hover-card');
    await waitFor(() => expect(card).toHaveTextContent('3 tables on VPS'));
    fireEvent.click(card);
    await waitForRealDialog();
    const dialog = screen.getByRole('dialog', { name: 'Space Shuttle' });
    // Labelled with the tournament being picked for.
    expect(dialog).toHaveTextContent('Daily Grind');
    expect(screen.queryByTestId('picks-hover-card')).toBeNull();
  });

  it('the pop-up shows the game\'s facts and lists its tables; a table opens to its details', async () => {
    signIn();
    stubFetch();
    renderPicks();
    const dialog = await openPopup('Space Shuttle');

    await waitFor(() => expect(dialog).toHaveTextContent('Solid state, 4 players, designed by Barry Oursler'));
    expect(dialog).toHaveTextContent('2,118,460');
    expect(dialog).toHaveTextContent('Available to pick');
    expect(dialog).toHaveTextContent('4.1 from 4 ratings');
    expect(dialog).toHaveTextContent('3 players on Arcaid have it');
    expect(dialog).toHaveTextContent('Outer Space');
    expect(dialog).toHaveTextContent('backglass, ROM, wheel art');
    // Everything it already had stays.
    expect(within(dialog).getByRole('link', { name: 'View full info' })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Global Scoreboard' })).toBeInTheDocument();

    const list = await within(dialog).findByTestId('quickview-tables');
    expect(list).toHaveTextContent('3 tables on VPS');
    const first = within(within(list).getByTestId('quickview-table-t5a')).getByRole('button');
    expect(first).toHaveAttribute('aria-expanded', 'false');
    expect(list).not.toHaveTextContent('VR room included');
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-expanded', 'true');
    expect(list).toHaveTextContent('By Bord, Rothbauerw');
    expect(list).toHaveTextContent('VR room included');
    expect(list).toHaveTextContent('Hybrid');
    const big = within(list).getAllByRole('img', { name: 'The v2.0 table' }).at(-1)!;
    expect(big).toHaveAttribute('src', '/api/global/tables/t5a/image');
    expect(big).toHaveAttribute('loading', 'lazy');
    const dl = within(list).getByRole('link', { name: /Download page on vpuniverse.com/ });
    expect(dl).toHaveAttribute('href', 'https://vpuniverse.com/files/file/5a');
    expect(dl).toHaveAttribute('target', '_blank');
    expect(dl).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(list).getByRole('button', { name: 'Pick this table' })).toBeInTheDocument();

    // A table with no picture has a placeholder.
    fireEvent.click(within(within(list).getByTestId('quickview-table-t5b')).getAllByRole('button')[0]!);
    expect(within(list).getAllByText('No picture').length).toBeGreaterThan(0);
  });

  it('Pick on a game with several tables opens the chooser, which sends the chosen table', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();
    const [pick] = await screen.findAllByRole('button', { name: 'Pick Space Shuttle' });
    fireEvent.click(pick!);
    await waitForRealDialog();
    const chooser = screen.getByRole('dialog', { name: 'Space Shuttle' });
    expect(chooser).toHaveTextContent('Pick a table · Daily Grind');
    expect(chooser).toHaveTextContent('VPS lists 3 tables for this game');
    const confirm = within(chooser).getByTestId('table-chooser-confirm');
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent('Choose a table');

    fireEvent.click(within(within(chooser).getByTestId('table-choice-t5b')).getAllByRole('button')[0]!);
    expect(confirm).toHaveTextContent('Queue v1.2 for Daily Grind');
    expect(within(chooser).getByTestId('table-choice-t5b')).toHaveTextContent('No picture on VPS');
    fireEvent.click(confirm);

    await waitFor(() => expect(pickBody(fetchMock)).toMatchObject({
      tournamentId: 't-1', gameName: 'Space Shuttle', globalGameId: 'gg-ss', vpsTableId: 't5b',
    }));
    expect(await screen.findByTestId('picks-confirmation')).toHaveTextContent('table v1.2 by UnclePaulie and 3 others');
  });

  it('"Any of these is fine" sends no table', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();
    const [pick] = await screen.findAllByRole('button', { name: 'Pick Pool Sharks' });
    fireEvent.click(pick!);
    await waitForRealDialog();
    const chooser = screen.getByRole('dialog', { name: 'Pool Sharks' });
    fireEvent.click(within(chooser).getByTestId('table-chooser-any'));
    const confirm = within(chooser).getByTestId('table-chooser-confirm');
    expect(confirm).toHaveTextContent('Queue any table for Daily Grind');
    fireEvent.click(confirm);
    await waitFor(() => expect(pickBody(fetchMock)).not.toBeNull());
    const body = pickBody(fetchMock);
    expect(body).toMatchObject({ globalGameId: 'gg-ps' });
    expect(body).not.toHaveProperty('vpsTableId');
  });

  it('a game with one table skips the chooser', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();
    const [pick] = await screen.findAllByRole('button', { name: 'Pick Big Trouble in Little China' });
    fireEvent.click(pick!);
    await waitForRealDialog();
    const dialog = screen.getByRole('dialog', { name: 'Pick a game' });
    expect(screen.queryByTestId('table-chooser-confirm')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Queue game' }));
    await waitFor(() => expect(pickBody(fetchMock)).not.toBeNull());
    expect(pickBody(fetchMock)).not.toHaveProperty('vpsTableId');
  });

  it('"Pick this table" in the pop-up opens the chooser with that table chosen', async () => {
    signIn();
    stubFetch();
    renderPicks();
    const dialog = await openPopup('Space Shuttle');
    const list = await within(dialog).findByTestId('quickview-tables');
    fireEvent.click(within(within(list).getByTestId('quickview-table-t5c')).getAllByRole('button')[0]!);
    fireEvent.click(within(list).getByRole('button', { name: 'Pick this table' }));
    await waitFor(() => expect(screen.getByTestId('table-chooser-confirm')).toHaveTextContent('Queue v1.1 for Daily Grind'));
    expect(within(screen.getByTestId('table-choice-t5c')).getAllByRole('button')[0]).toHaveAttribute('aria-pressed', 'true');
  });

  it('the queue names each pick\'s table, or how many it could be', async () => {
    signIn();
    const fetchMock = stubFetch([
      { id: 'q-1', game_name: 'Space Shuttle', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 1, global_game_id: 'gg-ss', picked_vps_table_id: 't5a' },
      { id: 'q-2', game_name: 'Pool Sharks', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 2, global_game_id: 'gg-ps', picked_vps_table_id: null },
      { id: 'q-3', game_name: 'Big Trouble in Little China', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 3, global_game_id: 'gg-bt', picked_vps_table_id: null },
    ]);
    renderPicks();
    expect(await screen.findByTestId('picks-queue-table-q-1')).toHaveTextContent('table v2.0 by Bord and 1 other');
    expect(await screen.findByTestId('picks-queue-table-q-2')).toHaveTextContent('any of its 2 tables');
    // One table: nothing to say.
    expect(screen.queryByTestId('picks-queue-table-q-3')).toBeNull();
    // Each queued game's tables once; none for the rest of the list.
    const calls = tableCalls(fetchMock);
    expect(new Set(calls).size).toBe(calls.length);
    expect(calls.sort()).toEqual(['/api/global/games/gg-bt/tables', '/api/global/games/gg-ps/tables', '/api/global/games/gg-ss/tables']);
  });

  it('only the latest Pick press opens anything, and the pressed Pick says it is working', async () => {
    signIn();
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    stubFetch([], { holdTables: { 'gg-ss': held } });
    renderPicks();
    // Space Shuttle's tables are slow to come.
    const [pickA] = await screen.findAllByRole('button', { name: 'Pick Space Shuttle' });
    fireEvent.click(pickA!);
    await waitFor(() => expect(pickA).toHaveAttribute('aria-busy', 'true'));
    expect(pickA).toHaveTextContent('Opening...');
    // A second press on it waits too; it opens nothing more.
    fireEvent.click(pickA!);
    // Meanwhile another game's Pick (one table: straight to the Pick window).
    const [pickB] = screen.getAllByRole('button', { name: 'Pick Big Trouble in Little China' });
    fireEvent.click(pickB!);
    await waitForRealDialog();
    const dialog = screen.getByRole('dialog', { name: 'Pick a game' });
    expect(dialog).toHaveTextContent('Big Trouble in Little China');
    await waitFor(() => expect(pickA).not.toHaveAttribute('aria-busy'));

    // Space Shuttle's tables arrive: no chooser over the Pick window, no new name in it.
    await act(async () => { release(); await new Promise(r => setTimeout(r, 30)); });
    expect(screen.queryByTestId('table-chooser-confirm')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Pick a game' })).toHaveTextContent('Big Trouble in Little China');
    expect(screen.getByRole('dialog', { name: 'Pick a game' })).not.toHaveTextContent('Space Shuttle');
  });

  it('the hover card closes when its game leaves the list, and stays closed when it comes back', async () => {
    signIn();
    stubFetch();
    renderPicks();
    const [name] = await screen.findAllByRole('link', { name: 'Space Shuttle' });
    fireEvent.mouseEnter(name!);
    await screen.findByTestId('picks-hover-card');
    const search = screen.getByPlaceholderText(/Search by title/);
    fireEvent.change(search, { target: { value: 'Pool' } });
    await waitFor(() => expect(screen.queryAllByRole('link', { name: 'Space Shuttle' })).toHaveLength(0));
    expect(screen.queryByTestId('picks-hover-card')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    await screen.findAllByRole('link', { name: 'Space Shuttle' });
    expect(screen.queryByTestId('picks-hover-card')).toBeNull();
  });

  it('switching tournament closes the hover card and the phone preview', async () => {
    signIn();
    stubFetch([], { tournaments: [...TOURNAMENTS, WEEKLY] });
    renderPicks();
    const [name] = await screen.findAllByRole('link', { name: 'Space Shuttle' });
    fireEvent.mouseEnter(name!);
    await screen.findByTestId('picks-hover-card');
    fireEvent.click(screen.getByRole('button', { name: /^Preview Space Shuttle/ }));
    expect(screen.getByTestId('picks-tap-preview')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('picks-rail-t-2'));
    await waitFor(() => expect(screen.getByTestId('picks-rail-t-2')).toHaveAttribute('aria-current', 'true'));
    await screen.findAllByRole('link', { name: 'Space Shuttle' });
    expect(screen.queryByTestId('picks-hover-card')).toBeNull();
    expect(screen.queryByTestId('picks-tap-preview')).toBeNull();
  });
});
