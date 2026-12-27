import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import UnusedCatalogueRows from '../UnusedCatalogueRows';
import { loadRealDialog } from '../../test/dialogTestUtils';
import type { HealthRow } from '../../lib/catalogueHealth';

/** C23.6 — tick rows nothing uses, confirm by name, delete, read what happened to each. */

vi.mock('../../lib/api', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/api')>(), api: { post: vi.fn() } }));
import { api } from '../../lib/api';
const post = vi.mocked(api.post);

const row = (id: string, name: string, over: Partial<HealthRow> = {}): HealthRow => ({
  id, name, manufacturer: null, year: null, type: 'pinball', imported_from: null, vps_id: null, opdb_id: null,
  igdb_id: null, atgames_id: null, ra_id: null, ipdb_url: null, ...over,
});
const ITEMS = [row('a', 'Alpha', { manufacturer: 'Bally', year: 1980 }), row('b', 'Beta', { imported_from: 'wizard' }), row('c', 'Gamma')];
const box = (name: RegExp) => screen.getByRole('checkbox', { name });

describe('UnusedCatalogueRows', () => {
  beforeAll(async () => { await loadRealDialog(); });
  beforeEach(() => { post.mockReset(); });

  it('starts with nothing ticked and nothing to delete', () => {
    render(<UnusedCatalogueRows items={ITEMS} onChanged={() => {}} />);
    for (const b of screen.getAllByRole('checkbox')) expect(b).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Delete 0 rows' })).toBeDisabled();
    expect(screen.getByText(/merge it under Old Wizard Rows/)).toBeInTheDocument();
  });

  it('names the ticked rows, deletes only after the confirm, and says what happened to each', async () => {
    post.mockResolvedValue({ deleted: [{ id: 'a', name: 'Alpha' }], skipped: [{ id: 'b', name: 'Beta', reason: 'In use: a score' }], failed: [] });
    const onChanged = vi.fn();
    render(<UnusedCatalogueRows items={ITEMS} onChanged={onChanged} />);
    fireEvent.click(box(/Alpha/));
    fireEvent.click(box(/Beta/));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 rows' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/cannot be undone/)).toBeInTheDocument();
    expect(within(dialog).getAllByRole('listitem').map(li => li.textContent)).toEqual(['Alpha (Bally 1980)', 'Beta (maker and year unknown)']);
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2 rows' }));
    const result = await screen.findByTestId('unused-result');
    expect(post).toHaveBeenCalledWith('/admin/catalogue/health/delete-unused', { ids: ['a', 'b'] });
    expect(result).toHaveTextContent('Deleted 1 row, kept 1 row.');
    expect(result).toHaveTextContent('Beta: kept. In use: a score.');
    expect(result).toHaveTextContent('Alpha: deleted.');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('Cancel deletes nothing and keeps the ticks', async () => {
    render(<UnusedCatalogueRows items={ITEMS} onChanged={() => {}} />);
    fireEvent.click(box(/Gamma/));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1 row' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(post).not.toHaveBeenCalled();
    expect(box(/Gamma/)).toBeChecked();
  });

  it('stops at 50 ticks, and says when the request fails', async () => {
    post.mockRejectedValue(new Error('Internal Server Error'));
    render(<UnusedCatalogueRows items={Array.from({ length: 51 }, (_, i) => row(`g${i}`, `Game ${i}`))} onChanged={() => {}} />);
    for (const b of screen.getAllByRole('checkbox').slice(0, 50)) fireEvent.click(b);
    expect(screen.getAllByRole('checkbox')[50]).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 50 rows' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete 50 rows' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('unused-result')).not.toBeInTheDocument();
  });
});
