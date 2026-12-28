import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const get = vi.fn();
const put = vi.fn();
const upload = vi.fn();
vi.mock('../../lib/api', () => {
    class ApiError extends Error {
        status: number; body: Record<string, unknown>;
        constructor(m: string, s: number, b: Record<string, unknown>) { super(m); this.status = s; this.body = b; }
    }
    return { ApiError, api: { get: (...a: unknown[]) => get(...a), put: (...a: unknown[]) => put(...a), upload: (...a: unknown[]) => upload(...a) } };
});

import { ApiError } from '../../lib/api';
import EditCatalogueGameModal from '../EditCatalogueGameModal';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';

const GAME = {
    id: 'g1', name: 'Galaga', manufacturer: 'Namco', year: 1981, type: 'arcade', platforms: '["arcade","nes"]',
    image_url: 'https://example.test/g.png', local_image_path: null, wheel_image_path: null, edited_fields: ['year', 'name'],
};

async function open(over: object = {}) {
    get.mockImplementation((url: string) => Promise.resolve(url.includes('same-name')
        ? { games: url.includes('type=arcade') ? [{ id: 'p', name: 'Galaga', type: 'pinball', manufacturer: 'Midway', year: 1990 }] : [] }
        : { ...GAME, ...over }));
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<EditCatalogueGameModal gameId="g1" name="Galaga" onClose={onClose} onSaved={onSaved} />);
    await screen.findByLabelText('Name');
    return { onClose, onSaved };
}
const field = (label: RegExp | string) => screen.getByLabelText(label) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'Save' });

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
    get.mockReset();
    put.mockReset().mockResolvedValue({ success: true });
    upload.mockReset().mockResolvedValue({ success: true });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
});

describe('EditCatalogueGameModal', () => {
    it('opens on what is stored and has nothing to save until something differs', async () => {
        await open();
        expect(field('Name').value).toBe('Galaga');
        expect(field(/^Maker/).value).toBe('Namco');
        expect(field(/^Year \(/).value).toBe('1981');
        expect(field('Type').value).toBe('arcade');
        expect(screen.getByRole('button', { name: 'Remove NES' })).toBeInTheDocument();
        expect(screen.getByAltText('The picture Galaga has now')).toHaveAttribute('src', GAME.image_url);
        expect(save()).toBeDisabled();
        fireEvent.change(field('Name'), { target: { value: ' Galaga ' } });
        expect(save()).toBeDisabled();
    });

    it('asks before it discards edits', async () => {
        const { onClose } = await open();
        fireEvent.change(field('Name'), { target: { value: 'Galaga 88' } });
        fireEvent.keyDown(field('Name'), { key: 'Escape' });
        await answerConfirm('Discard your changes?', 'Cancel');
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).toBeNull());
        expect(onClose).not.toHaveBeenCalled();
        expect(field('Name').value).toBe('Galaga 88');

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        await answerConfirm('Discard your changes?', 'Discard changes');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(put).not.toHaveBeenCalled();
    });

    it('closes without a question when nothing changed', async () => {
        const { onClose } = await open();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).toBeNull();
    });

    it('sends only what changed; an emptied maker goes as null', async () => {
        const { onSaved } = await open();
        fireEvent.change(field(/^Maker/), { target: { value: ' ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Remove NES' }));
        fireEvent.click(save());
        await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
        expect(put).toHaveBeenCalledWith('/admin/catalogue/games/g1', { manufacturer: null, platforms: ['arcade'] });
    });

    it('says what is wrong with a year or an empty name and sends nothing', async () => {
        await open();
        fireEvent.change(field(/^Year \(/), { target: { value: '81' } });
        fireEvent.change(field('Name'), { target: { value: '' } });
        fireEvent.click(save());
        expect(screen.getByText('Four digits, like 1981, or leave it empty.')).toBeInTheDocument();
        expect(screen.getByText('A game needs a name.')).toBeInTheDocument();
        expect(put).not.toHaveBeenCalled();
    });

    it('shows the warnings, then saves them confirmed; another edit asks afresh', async () => {
        const { onSaved } = await open();
        put.mockRejectedValueOnce(new ApiError('Check', 409, { code: 'CONFIRM', warnings: ['It is in "Daily Grind" now.'] }));
        fireEvent.change(field('Type'), { target: { value: 'pinball' } });
        fireEvent.click(save());
        expect(await screen.findByText('It is in "Daily Grind" now.')).toBeInTheDocument();
        fireEvent.change(field(/^Year \(/), { target: { value: '1982' } });
        expect(screen.queryByText('It is in "Daily Grind" now.')).not.toBeInTheDocument();

        put.mockRejectedValueOnce(new ApiError('Check', 409, { code: 'CONFIRM', warnings: ['It is in "Daily Grind" now.'] }));
        fireEvent.click(save());
        fireEvent.click(await screen.findByRole('button', { name: 'Save anyway' }));
        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        expect(put).toHaveBeenLastCalledWith('/admin/catalogue/games/g1', { type: 'pinball', year: 1982, confirmed: true });
    });

    it('shows a refusal as the server wrote it and stays open', async () => {
        const { onSaved } = await open();
        put.mockRejectedValue(new ApiError('"Galaga" (Pinball, Namco 1981) is already in the catalogue.', 409, { code: 'TAKEN' }));
        fireEvent.change(field('Type'), { target: { value: 'pinball' } });
        fireEvent.click(save());
        expect(await screen.findByRole('alert')).toHaveTextContent('is already in the catalogue');
        expect(onSaved).not.toHaveBeenCalled();
        expect(save()).not.toBeDisabled();
    });

    it('sends a new picture as a form, and takes one off', async () => {
        await open();
        fireEvent.click(screen.getByRole('button', { name: 'Take the picture off' }));
        fireEvent.click(save());
        await waitFor(() => expect(put).toHaveBeenCalledWith('/admin/catalogue/games/g1', { remove_picture: true }));
    });

    it('a new picture goes as a form with the other changes', async () => {
        const { onSaved } = await open();
        const file = new File(['x'], 'g.png', { type: 'image/png' });
        fireEvent.change(field(/^New picture/), { target: { files: [file] } });
        fireEvent.change(field(/^Year \(/), { target: { value: '' } });
        fireEvent.click(save());
        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        const [url, body, method] = upload.mock.calls[0] as [string, FormData, string];
        expect([url, method]).toEqual(['/admin/catalogue/games/g1', 'PUT']);
        expect(Object.fromEntries(body.entries())).toMatchObject({ year: '' });
        expect((body.get('picture') as File).name).toBe('g.png');
        expect(put).not.toHaveBeenCalled();
    });

    it('gives a field set by hand back to the imports', async () => {
        await open();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Year' }));
        fireEvent.click(save());
        await waitFor(() => expect(put).toHaveBeenCalledWith('/admin/catalogue/games/g1', { release: ['year'] }));
        // An import never writes a name, so there is nothing to give back there.
        expect(screen.queryByRole('checkbox', { name: 'Name' })).not.toBeInTheDocument();
    });

    it('notes a game of the same name under another type, and does not stop the save', async () => {
        await open();
        expect(await screen.findByText('Arcade "Galaga" also exists as a pinball table (Midway 1990).')).toBeInTheDocument();
        fireEvent.change(field(/^Year \(/), { target: { value: '1982' } });
        expect(save()).not.toBeDisabled();
    });

    it('closes on Cancel and on Escape without saving', async () => {
        const { onClose } = await open();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(2);
        expect(put).not.toHaveBeenCalled();
    });
});
