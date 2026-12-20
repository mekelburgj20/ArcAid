import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import DeleteScoreModal from '../DeleteScoreModal';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * B1 (ADR 0054) - the delete confirm for one play that counts in several
 * tournaments names the others and offers "this tournament only" or "every
 * tournament"; a score in one tournament gets the plain confirm, whose Delete
 * takes only that row.
 */
function stubSamePlay(body: object | null) {
    const fetchMock = vi.fn(() => Promise.resolve(body
        ? { ok: true, json: () => Promise.resolve(body) }
        : { ok: false, json: () => Promise.resolve({}) }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    return fetchMock;
}

describe('DeleteScoreModal', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it('names the other tournaments and lets the viewer choose the scope', async () => {
        const fetchMock = stubSamePlay({
            historyId: 7, tournamentName: 'Daily Grind',
            others: [{ historyId: 9, tournamentName: 'Weekly Marathon of Very Long Names' }],
        });
        const onDelete = vi.fn();
        render(<DeleteScoreModal roomId="room-1" historyId={7} score={50_000_000} source="community" token="tok" onDelete={onDelete} onCancel={() => {}} />);
        await waitForRealDialog();

        expect(await screen.findByText(/also in "Weekly Marathon of Very Long Names"/)).toBeInTheDocument();
        expect(screen.getByText(/counts in "Daily Grind"/)).toBeInTheDocument();
        expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/rooms/room-1/score-history/7/same-play');

        fireEvent.click(screen.getByRole('button', { name: 'Delete from this tournament only' }));
        expect(onDelete).toHaveBeenLastCalledWith('row');
        fireEvent.click(screen.getByRole('button', { name: 'Delete from every tournament' }));
        expect(onDelete).toHaveBeenLastCalledWith('play');
        // Focus starts on Cancel: Enter without choosing deletes nothing.
        expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    });

    it('a score in one tournament gets the plain confirm, which deletes only that row', async () => {
        stubSamePlay({ historyId: 7, tournamentName: 'Daily Grind', others: [] });
        const onDelete = vi.fn();
        render(<DeleteScoreModal roomId="room-1" historyId={7} score={4200} token="tok" onDelete={onDelete} onCancel={() => {}} />);
        await waitForRealDialog();
        expect(await screen.findByText('Delete this score (4,200)?')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delete from every tournament' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        expect(onDelete).toHaveBeenCalledWith('row');
    });

    it('when the server cannot say, it is the plain confirm', async () => {
        stubSamePlay(null);
        const onDelete = vi.fn();
        render(<DeleteScoreModal roomId="room-1" historyId={7} score={4200} token="tok" onDelete={onDelete} onCancel={() => {}} />);
        await waitForRealDialog();
        fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
        expect(onDelete).toHaveBeenCalledWith('row');
    });
});
