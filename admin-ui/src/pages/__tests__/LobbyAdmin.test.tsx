import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LobbyAdmin from '../LobbyAdmin';
import { ToastContext } from '../../components/Toast';
import { RoomContext } from '../../contexts/RoomContext';
import { isoToLocalInput, localInputToIso } from '../../lib/localDateTime';

/**
 * The room's Lobby settings (G22): a time shows and saves in the admin's own
 * zone, a failed save says so, and a page that did not load offers no save.
 */

const toast = vi.fn();
const from = '2026-11-20T18:30:00.000Z';
const ann = {
    id: 'a1', title: 'Finals', body: null, image_url: null, cta_url: null, cta_label: null, type: 'event',
    event_datetime: null, display_from: from, display_until: null, sort_order: 0, created_at: from,
};

function mockFetch(opts: { failConfig?: boolean; failWrites?: boolean } = {}) {
    const fn = vi.fn((url: string, init?: RequestInit) => {
        const reply = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
        if (init?.method && init.method !== 'GET') return opts.failWrites ? reply(500, { error: 'x' }) : reply(200, { ok: true });
        if (url.includes('/lobby/config')) return opts.failConfig ? reply(500, { error: 'x' }) : reply(200, { socialLinks: [{ type: 'twitch', url: 'https://twitch.tv/x' }] });
        if (url.includes('/announcements/all')) return reply(200, [ann]);
        return reply(200, []);
    });
    vi.stubGlobal('fetch', fn as unknown as typeof fetch);
    return fn;
}

const renderPage = () => render(
    <MemoryRouter>
        <ToastContext.Provider value={{ toast }}>
            <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'mox', roomName: 'Mox' }}>
                <LobbyAdmin />
            </RoomContext.Provider>
        </ToastContext.Provider>
    </MemoryRouter>,
);

const sent = (fn: ReturnType<typeof mockFetch>, method: string) => {
    const call = fn.mock.calls.find(c => c[1]?.method === method);
    return call && JSON.parse(String(call[1]!.body));
};

describe('LobbyAdmin', () => {
    beforeEach(() => { localStorage.clear(); toast.mockClear(); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('shows a stored time in this device\'s zone and saves the same moment back', async () => {
        const fn = mockFetch();
        renderPage();
        fireEvent.click(within(await screen.findByRole('group', { name: 'Actions for Finals' })).getByText('Edit'));
        const date = screen.getByLabelText('Show from date') as HTMLInputElement;
        expect(date.value).toBe(isoToLocalInput(from).split('T')[0]);
        fireEvent.click(screen.getByText('Save announcement'));
        await waitFor(() => expect(sent(fn, 'PUT')?.display_from).toBe(from));
    });

    it('says so when a save fails, and keeps what was typed', async () => {
        mockFetch({ failWrites: true });
        renderPage();
        fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'Hello' } });
        fireEvent.click(screen.getByText('Save message'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not save. Try again.', 'error'));
        expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Hello');
    });

    it('a link whose removal fails stays in the list', async () => {
        mockFetch({ failWrites: true });
        renderPage();
        fireEvent.click(await screen.findByRole('button', { name: 'Remove link 1' }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not save. Try again.', 'error'));
        expect(screen.getByRole('button', { name: 'Remove link 1' })).toBeTruthy();
    });

    it('offers nothing to save when the settings did not load', async () => {
        mockFetch({ failConfig: true });
        renderPage();
        expect((await screen.findByRole('alert')).textContent).toContain('Could not load the Lobby settings');
        expect(screen.queryByText('Save links')).toBeNull();
    });
});

describe('localDateTime', () => {
    it('goes there and back', () => {
        expect(localInputToIso(isoToLocalInput(from))).toBe(from);
        expect(isoToLocalInput(null)).toBe('');
        expect(localInputToIso('')).toBeNull();
    });
});
