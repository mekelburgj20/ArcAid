import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import CatalogueHealthCard from '../CatalogueHealthCard';
import { CHECK_TEXT, type HealthReport, type HealthRow } from '../../lib/catalogueHealth';

/**
 * C23.1 (ADR 0053) — Global Catalogue -> Catalogue health. Read-only: each check
 * shows its count, the change since the last nightly snapshot, and its rows on
 * demand.
 */

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn() },
}));

import { api } from '../../lib/api';
const mockedGet = vi.mocked(api.get);

function r(over: Partial<HealthRow> & Pick<HealthRow, 'id' | 'name'>): HealthRow {
  return {
    manufacturer: null, year: null, type: 'pinball', imported_from: null, vps_id: null, opdb_id: null,
    igdb_id: null, atgames_id: null, ra_id: null, ipdb_url: null, ...over,
  };
}

const REPORT: HealthReport = {
  checkedAt: '2026-12-02T12:00:00.000Z',
  approvedRows: 4118,
  previous: { takenAt: '2026-12-02 10:30:00', counts: { likely_duplicates: 1, no_source: 244, shared_names: 201 } },
  checks: [
    { key: 'shared_ids', count: 0, alerts: true, items: [] },
    {
      key: 'likely_duplicates', count: 2, alerts: true, items: [{
        label: 'X-Files (Sega 1997)',
        rows: [
          r({ id: 'stray', name: 'X-Files (Sega 1997)', manufacturer: 'Sega', year: 1997 }),
          r({ id: 'sega', name: 'The X Files (Sega, 1997)', manufacturer: 'Sega', year: 1997, vps_id: 'ImqfuWt4', imported_from: 'vps' }),
        ],
      }],
    },
    { key: 'no_source', count: 240, alerts: true, items: [] },
    { key: 'shared_names', count: 201, alerts: false, items: [] },
  ],
};

describe('CatalogueHealthCard', () => {
  beforeEach(() => {
    mockedGet.mockReset();
    mockedGet.mockResolvedValue(REPORT);
  });

  it('checks on request and shows each count against last night', async () => {
    render(<CatalogueHealthCard />);
    expect(mockedGet).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /check the catalogue/i }));

    const list = await screen.findByTestId('catalogue-health');
    expect(mockedGet).toHaveBeenCalledWith('/admin/catalogue/health');
    expect(within(list).getByText(CHECK_TEXT.likely_duplicates.label)).toBeInTheDocument();
    expect(within(list).getByText('+1 since last night')).toBeInTheDocument();
    expect(within(list).getByText('-4 since last night')).toBeInTheDocument();
    expect(within(list).getByText('same as last night')).toBeInTheDocument();
  });

  it('opens a check to list its rows, each a link to the game page', async () => {
    render(<CatalogueHealthCard />);
    fireEvent.click(screen.getByRole('button', { name: /check the catalogue/i }));
    await screen.findByTestId('catalogue-health');

    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHECK_TEXT.likely_duplicates.label) }));

    expect(screen.getByRole('link', { name: 'X-Files (Sega 1997)' })).toHaveAttribute('href', '/games/stray');
    expect(screen.getByRole('link', { name: 'The X Files (Sega, 1997)' })).toHaveAttribute('href', '/games/sega');
    expect(screen.getByText(/VPS ImqfuWt4 · from vps/)).toBeInTheDocument();
    expect(screen.getByText('The first 1 of 2.')).toBeInTheDocument();
  });

  it('a check with nothing in it cannot be opened', async () => {
    render(<CatalogueHealthCard />);
    fireEvent.click(screen.getByRole('button', { name: /check the catalogue/i }));
    await screen.findByTestId('catalogue-health');

    expect(screen.getByRole('button', { name: new RegExp(CHECK_TEXT.shared_ids.label) })).toBeDisabled();
  });

  it('says when the check fails', async () => {
    mockedGet.mockRejectedValue(new Error('Internal Server Error'));
    render(<CatalogueHealthCard />);
    fireEvent.click(screen.getByRole('button', { name: /check the catalogue/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Internal Server Error');
  });
});
