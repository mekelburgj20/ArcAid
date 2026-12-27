import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { answerConfirm } from '../../test/dialogTestUtils';
import ReviewQueueCard from '../ReviewQueueCard';

/**
 * C23.3.3 (ADR 0053 decision 3) — Global Catalogue -> New games to review:
 * provisional games an import made, kept or merged one at a time.
 */

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

import { api } from '../../lib/api';
const mockedGet = vi.mocked(api.get);
const mockedPost = vi.mocked(api.post);

const ITEMS = {
  items: [
    {
      id: 'loco-retro', name: 'Locomotion Retro Edition', manufacturer: null, year: null,
      imported_from: 'steam-pinball', provisional_since: new Date().toISOString(),
      records: [{ source: 'steam', key: '444930:locomotion retro edition', name: 'Locomotion Retro Edition' }],
      candidates: [{ id: 'loco', name: 'Locomotion', manufacturer: 'Zaccaria', year: 1981, vps_id: 'loco', imported_from: 'vps', type: 'pinball', platforms: ['vpx'] }],
      globalScores: 3, type: 'pinball', platforms: ['steam'], added_by_room: null,
    },
    {
      id: 'red-show', name: 'Red Show Retro', manufacturer: 'Zaccaria', year: 2024,
      imported_from: 'atgames', provisional_since: new Date(Date.now() - 9 * 86_400_000).toISOString(),
      records: [{ source: 'atgames', key: '4411', name: 'Red Show Retro' }],
      candidates: [], globalScores: 0, type: 'pinball', platforms: [], added_by_room: null,
    },
  ],
};

describe('ReviewQueueCard', () => {
  beforeEach(() => {
    mockedGet.mockReset();
    mockedPost.mockReset();
    mockedGet.mockResolvedValue(ITEMS);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('lists each waiting game with where it came from, its records and the games its name finds', async () => {
    render(<ReviewQueueCard />);
    expect(await screen.findByTestId('review-count')).toHaveTextContent('2 waiting');
    const loco = screen.getByTestId('review-loco-retro');
    expect(within(loco).getByText(/from Steam, today · 3 Global scores/)).toBeInTheDocument();
    expect(within(loco).getByText('Steam 444930:locomotion retro edition')).toBeInTheDocument();
    expect(within(loco).getByRole('button', { name: /Merge into Locomotion/ })).toBeInTheDocument();
    const red = screen.getByTestId('review-red-show');
    expect(within(red).getByText(/from AtGames, 9 days ago/)).toBeInTheDocument();
    expect(within(red).getByText(/No other pinball table in the catalogue has this name/)).toBeInTheDocument();
  });

  it('notes a game of the same name across the pinball line, and still keeps it', async () => {
    mockedGet.mockResolvedValue({ items: [{
      ...ITEMS.items[1], id: 'gal', name: 'Galaga', type: 'arcade',
      same_name: [{ id: 'p', name: 'Galaga', type: 'pinball', manufacturer: null, year: null }],
    }] });
    render(<ReviewQueueCard />);
    const card = await screen.findByTestId('review-gal');
    expect(within(card).getByTestId('same-name-note')).toHaveTextContent('Arcade "Galaga" also exists as a pinball table.');
    expect(within(card).getByRole('button', { name: /Keep as a new game/ })).not.toBeDisabled();
  });

  it('keeps a game and merges another, each through its route', async () => {
    mockedPost.mockResolvedValueOnce({ success: true, kept: 1 })
      .mockResolvedValueOnce({ success: true, merged: [{ sourceId: 'loco-retro', targetId: 'loco', scoresMoved: 3 }], failed: [] });
    render(<ReviewQueueCard />);
    const red = await screen.findByTestId('review-red-show');
    fireEvent.click(within(red).getByRole('button', { name: /Keep as a new game/ }));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith('/admin/catalogue/review/keep', { ids: ['red-show'] }));
    expect(await screen.findByText('Kept "Red Show Retro" as a new game.')).toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('review-loco-retro')).getByRole('button', { name: /Merge into Locomotion/ }));
    await answerConfirm('Merge "Locomotion Retro Edition" into "Locomotion"?', 'Merge');
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith('/admin/catalogue/review/merge', { pairs: [{ sourceId: 'loco-retro', targetId: 'loco' }] }));
    expect(await screen.findByText('Merged "Locomotion Retro Edition" into "Locomotion".')).toBeInTheDocument();
  });

  it('shows a game a room added by hand, and searches only its own kind', async () => {
    mockedGet.mockImplementation((path: string) => Promise.resolve(path.startsWith('/admin/catalogue/review/targets')
      ? { games: [{ id: 'gal2', name: 'Galaga 88', manufacturer: 'Namco', year: 1987, vps_id: null, imported_from: 'mame', type: 'arcade', platforms: ['arcade'] }] }
      : { items: [{
        id: 'gal', name: 'Galaga Special', manufacturer: 'Namco', year: 1981, type: 'arcade', platforms: ['arcade', 'nes'],
        imported_from: 'manual', provisional_since: new Date().toISOString(), records: [], candidates: [], globalScores: 0,
        image_url: null, local_image_path: 'data/catalogue-images/manual/a.png', wheel_image_path: null,
        added_by_room: { name: 'Alpha Arcade', slug: 'alpha' },
      }] }) as never);
    render(<ReviewQueueCard />);
    const row = await screen.findByTestId('review-gal');
    expect(within(row).getByText('Arcade · Namco 1981 · NES')).toBeInTheDocument();
    expect(within(row).getByText(/added by hand in Alpha Arcade, today/)).toBeInTheDocument();
    expect(within(row).getByText(/No other video or arcade game/)).toBeInTheDocument();
    expect(row.querySelector('img')).toHaveAttribute('src', '/api/catalogue-images/manual/a.png');
    fireEvent.click(within(row).getByRole('button', { name: /Find another game/ }));
    expect(await within(row).findByRole('button', { name: /Merge into Galaga 88/ })).not.toHaveTextContent('VPS');
    expect(mockedGet).toHaveBeenCalledWith('/admin/catalogue/review/targets?q=Galaga%20Special&type=arcade');
  });

  it('says so when nothing is waiting', async () => {
    mockedGet.mockResolvedValue({ items: [] });
    render(<ReviewQueueCard />);
    expect(await screen.findByText(/Nothing waiting/)).toBeInTheDocument();
  });
});
