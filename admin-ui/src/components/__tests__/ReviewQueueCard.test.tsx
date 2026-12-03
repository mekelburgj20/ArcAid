import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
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
      candidates: [{ id: 'loco', name: 'Locomotion', manufacturer: 'Zaccaria', year: 1981, vps_id: 'loco', imported_from: 'vps' }],
      globalScores: 3,
    },
    {
      id: 'red-show', name: 'Red Show Retro', manufacturer: 'Zaccaria', year: 2024,
      imported_from: 'atgames', provisional_since: new Date(Date.now() - 9 * 86_400_000).toISOString(),
      records: [{ source: 'atgames', key: '4411', name: 'Red Show Retro' }],
      candidates: [], globalScores: 0,
    },
  ],
};

describe('ReviewQueueCard', () => {
  beforeEach(() => {
    mockedGet.mockReset();
    mockedPost.mockReset();
    mockedGet.mockResolvedValue(ITEMS);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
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
    expect(within(red).getByText(/No game in the catalogue has this name/)).toBeInTheDocument();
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
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith('/admin/catalogue/review/merge', { pairs: [{ sourceId: 'loco-retro', targetId: 'loco' }] }));
    expect(await screen.findByText('Merged "Locomotion Retro Edition" into "Locomotion".')).toBeInTheDocument();
  });

  it('says so when nothing is waiting', async () => {
    mockedGet.mockResolvedValue({ items: [] });
    render(<ReviewQueueCard />);
    expect(await screen.findByText(/Nothing waiting/)).toBeInTheDocument();
  });
});
