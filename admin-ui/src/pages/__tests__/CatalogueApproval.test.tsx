import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const toast = vi.fn();
vi.mock('../../components/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../../lib/api', () => ({ ApiError: class extends Error {}, api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), upload: vi.fn() } }));

import { api } from '../../lib/api';
import CatalogueApproval from '../CatalogueApproval';

const get = vi.mocked(api.get);
const post = vi.mocked(api.post);

const row = (id: string, name: string, over: object = {}) => ({
    id, name, manufacturer: null, year: null, type: 'arcade', platforms: ['arcade'], imported_from: 'igdb',
    image_url: null, local_image_path: null, wheel_image_path: null, waiting_since: '2026-12-01 10:00:00',
    room: null, sent_by: null, same_name: [], ...over,
});
const ROWS = [
    row('g', 'Galaga', { same_name: [{ id: 'p', name: 'Galaga', type: 'pinball', manufacturer: null, year: null }] }),
    row('x', 'Xevious'),
    row('b', 'Black Hole', { type: 'pinball', platforms: ['vpx'], imported_from: 'manual', room: { name: 'RTX Pinball', slug: 'rtx' }, sent_by: 'Sam' }),
];
let first: { data: unknown[]; total: number; nextCursor: string | null };

async function open() {
    render(<MemoryRouter><CatalogueApproval /></MemoryRouter>);
    await screen.findByTestId(`pending-${(first.data[0] as { id: string }).id}`);
}

beforeEach(() => {
    toast.mockReset();
    post.mockReset();
    first = { data: ROWS, total: 3, nextCursor: null };
    get.mockReset().mockImplementation((url: string) => Promise.resolve(
        url.includes('cursor=') ? { data: [row('z', 'Zaxxon')], total: 4, nextCursor: null } : first,
    ));
});

describe('Catalogue approvals', () => {
    it('says who sent each game and which names another game has', async () => {
        await open();
        expect(within(screen.getByTestId('pending-b')).getByText(/Sam in/)).toBeInTheDocument();
        expect(within(screen.getByTestId('pending-b')).getByRole('link', { name: 'RTX Pinball' })).toHaveAttribute('href', '/rtx/admin');
        expect(within(screen.getByTestId('pending-x')).getByText(/From IGDB/)).toBeInTheDocument();
        expect(within(screen.getByTestId('pending-g')).getByTestId('same-name-note')).toHaveTextContent('Arcade "Galaga" also exists as a pinball table.');
        expect(within(screen.getByTestId('pending-x')).queryByTestId('same-name-note')).not.toBeInTheDocument();
    });

    it('approves the ticked games and names the ones that could not be', async () => {
        await open();
        expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select all 3 shown' }));
        expect(screen.getByTestId('approvals-count')).toHaveTextContent('3 selected');
        expect(screen.getByTestId('selected-same-name')).toHaveTextContent('1 shares its name with another game');
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select Black Hole' }));

        post.mockResolvedValue({ approved: [{ id: 'g', name: 'Galaga' }], failed: [{ id: 'x', name: 'Xevious', error: 'Turned down in the meantime.' }] });
        fireEvent.click(screen.getByRole('button', { name: 'Approve 2 games' }));
        await waitFor(() => expect(screen.queryByTestId('pending-g')).not.toBeInTheDocument());
        expect(post).toHaveBeenCalledWith('/admin/catalogue/pending/approve', { ids: ['g', 'x'] });
        expect(screen.getByTestId('approve-failed')).toHaveTextContent('"Xevious": Turned down in the meantime.');
        expect(screen.getByTestId('pending-x')).toBeInTheDocument();
        expect(toast).toHaveBeenCalledWith('Approved 1 game', 'success');
    });

    it('takes 200 at most in one go', async () => {
        first = { data: Array.from({ length: 205 }, (_, i) => row(`r${i}`, `Game ${i}`)), total: 4000, nextCursor: 'c' };
        await open();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select the first 200' }));
        expect(screen.getByRole('button', { name: 'Approve 200 games' })).toBeInTheDocument();
        expect(screen.getByRole('checkbox', { name: 'Select Game 204' })).toBeDisabled();
        expect(screen.getByRole('checkbox', { name: 'Select Game 3' })).not.toBeDisabled();
    });

    it('shows the next page, and searching starts again with nothing ticked', async () => {
        first = { data: ROWS, total: 4, nextCursor: '0|2026|b' };
        await open();
        fireEvent.click(screen.getByRole('button', { name: 'Show more (1 left)' }));
        expect(await screen.findByTestId('pending-z')).toBeInTheDocument();
        expect(screen.getByTestId('pending-g')).toBeInTheDocument();
        expect(get.mock.calls.at(-1)![0]).toContain(`cursor=${encodeURIComponent('0|2026|b')}`);

        fireEvent.click(screen.getByRole('checkbox', { name: 'Select Zaxxon' }));
        first = { data: [], total: 0, nextCursor: null };
        fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'nope' } });
        expect(await screen.findByText('Nothing waiting matches')).toBeInTheDocument();
        expect(get.mock.calls.at(-1)![0]).toContain('q=nope');
    });

    it('still approves, turns down and merges one game', async () => {
        post.mockResolvedValue({ ok: true });
        await open();
        fireEvent.click(screen.getByRole('button', { name: 'Approve Xevious' }));
        await waitFor(() => expect(screen.queryByTestId('pending-x')).not.toBeInTheDocument());
        expect(post).toHaveBeenCalledWith('/admin/catalogue/pending/x/approve', {});

        fireEvent.click(screen.getByRole('button', { name: 'Turn down Black Hole' }));
        fireEvent.change(await screen.findByLabelText(/Reason/), { target: { value: ' a mod ' } });
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject' }));
        await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/catalogue/pending/b/reject', { reason: 'a mod' }));

        get.mockResolvedValue({ data: [{ id: 't', name: 'Galaga', type: 'arcade', manufacturer: 'Namco', year: 1981 }] });
        fireEvent.click(await screen.findByRole('button', { name: 'Merge Galaga into another game' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Merge into Galaga (Arcade · Namco 1981)' }));
        await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/catalogue/pending/g/merge_into/t', {}));
    });
});
