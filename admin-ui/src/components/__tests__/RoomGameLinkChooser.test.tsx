import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import CatalogueHealthCard from '../CatalogueHealthCard';
import { CHECK_TEXT, type HealthItem, type HealthReport, type HealthRow } from '../../lib/catalogueHealth';

/**
 * C23.4.3: Catalogue health asks which catalogue game a room's game of a shared
 * name is, tells the choices apart, and lets a wrong answer be changed.
 */

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
import { api } from '../../lib/api';
const get = vi.mocked(api.get);
const post = vi.mocked(api.post);

const row = (id: string, manufacturer: string, year: number, over: Partial<HealthRow> = {}): HealthRow => ({
  id, name: 'Domino', manufacturer, year, type: 'pinball', imported_from: 'vps', vps_id: null, opdb_id: null,
  igdb_id: null, atgames_id: null, ra_id: null, ipdb_url: null,
  image_url: `https://img.example/${id}.png`, platforms: ['vpx'], told_apart_by: `${manufacturer} ${year}`, ...over,
});
const ROWS = [row('dg', 'Gottlieb', 1968), row('dw', 'Williams', 1952, { image_url: null })];
const item = (room: string, linkedTo: string | null): HealthItem => ({
  label: `Domino in ${room}`, rows: ROWS,
  game: { roomId: `id-${room}`, tournamentId: null, name: 'Domino', linkedTo, live: 1, finished: 2 },
});
const report = (tied: HealthItem[], linked: HealthItem[]): HealthReport => ({
  checkedAt: '2026-12-13T12:00:00.000Z', approvedRows: 2, previous: null,
  checks: [{ key: 'room_games_tied', count: tied.length, alerts: true, items: tied, linked }],
});

const RESULT = { to: { id: 'dw', name: 'Domino' }, games: 3, scores: 4, globalScores: 0, ratings: 2 };

async function openCheck(r: HealthReport) {
  get.mockResolvedValueOnce(r);
  render(<CatalogueHealthCard />);
  fireEvent.click(screen.getByRole('button', { name: /check the catalogue/i }));
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(CHECK_TEXT.room_games_tied.label) }));
}

describe('RoomGameLinkChooser', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
  });

  it('shows what tells the games apart, links the one chosen and reads the report again', async () => {
    await openCheck(report([item('Alpha', null)], []));
    const choices = screen.getByRole('list', { name: 'Games Domino in Alpha may be' });
    const [g, w] = within(choices).getAllByRole('listitem');
    expect(g).toHaveTextContent(/Domino \(Gottlieb 1968\).*Pinball · /);
    expect(g.querySelector('img')).toHaveAttribute('src', expect.stringContaining('dg.png'));
    expect(w).toHaveTextContent('Domino (Williams 1952)');
    expect(screen.getByText(/already played are not sent there/)).toBeInTheDocument();

    post.mockResolvedValue(RESULT);
    get.mockResolvedValueOnce(report([], [item('Alpha', 'dw')]));
    fireEvent.click(screen.getByRole('button', { name: 'Domino in Alpha is Domino (Williams 1952)' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/catalogue/room-game-link', {
      roomId: 'id-Alpha', tournamentId: null, name: 'Domino', from: null, globalGameId: 'dw',
    }));
    const said = await screen.findByRole('status');
    expect(said).toHaveTextContent('Domino in Alpha is now Domino (Williams 1952): 3 games linked, 2 room ratings moved to it.');
    expect(said).toHaveFocus();
    expect(screen.queryByRole('list', { name: 'Games Domino in Alpha may be' })).toBeNull();
  });

  it('a wrong one is changed under Already linked, also when nothing else is in the check', async () => {
    await openCheck(report([], [item('Alpha', 'dw')]));
    fireEvent.click(screen.getByRole('button', { name: /Already linked \(1\)/ }));
    expect(screen.getByText(/Linked to Domino \(Williams 1952\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Change Domino in Alpha/ }));

    const choices = screen.getByRole('list', { name: 'Games Domino in Alpha may be' });
    expect(within(choices).getAllByRole('button')).toHaveLength(1); // not the one it has
    post.mockResolvedValue({ ...RESULT, to: { id: 'dg', name: 'Domino' }, globalScores: 1, ratings: 0 });
    get.mockResolvedValueOnce(report([], [item('Alpha', 'dg')]));
    fireEvent.click(within(choices).getByRole('button'));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/catalogue/room-game-link',
      expect.objectContaining({ from: 'dw', globalGameId: 'dg' })));
    expect(await screen.findByRole('status')).toHaveTextContent('1 Global Scoreboard score moved to it');
  });

  it('says why when it cannot, and keeps the choice on the page', async () => {
    await openCheck(report([item('Alpha', null)], []));
    post.mockRejectedValue(new Error('This game has changed since the check. Check the catalogue again.'));
    fireEvent.click(screen.getByRole('button', { name: /is Domino \(Gottlieb 1968\)/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the catalogue again');
    expect(screen.getByRole('button', { name: /is Domino \(Gottlieb 1968\)/ })).toBeEnabled();
  });
});
