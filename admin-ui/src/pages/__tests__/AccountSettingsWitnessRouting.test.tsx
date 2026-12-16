import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AccountSettings from '../AccountSettings';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ThemeProvider } from '../../components/ThemeProvider';

/**
 * v2.153.1 — the "Send scores to" picker on a paired Witness cabinet.
 *
 * This file exists because of a live bug: the picker read `id` off
 * `/api/me/rooms`, which returns **`roomId`** (`RoomForUser`). Every option was
 * therefore rendered with `value={undefined}`, and a valueless `<option>` falls
 * back to its own TEXT — so choosing "RTX_Pinball" submitted the room's NAME as
 * the room id, and the server correctly answered *"You are not a member of that
 * room"*. The failure looked like a permissions problem and was a field name.
 *
 * What this pins is the CONTRACT BETWEEN TWO ENDPOINTS: whatever the rooms list
 * calls its identifier, the PATCH must carry that exact value.
 */

const ROOM_ID = '3f2b1c88-0000-4a11-9e77-aaaabbbbcccc';

function b64url(obj: object): string {
    return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(payload: object): string {
    return `${b64url({ alg: 'none' })}.${b64url(payload)}.sig`;
}

function signIn(discordId = '123456789012345678') {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    localStorage.setItem('arcaid_player_token', fakeJwt({ discordId, username: 'Tester', avatar: null, exp }));
    localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

type FetchArgs = [url: string, init?: RequestInit];

function stubFetch(opts: { device?: Record<string, unknown>; tournaments?: unknown[] } = {}) {
    const patches: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn((...args: FetchArgs) => {
        const [url, init] = args;
        const method = (init?.method || 'GET').toUpperCase();
        const j = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

        if (url.includes('/me/witness/devices')) {
            if (method === 'PATCH') {
                patches.push({ url, body: JSON.parse(String(init!.body)) });
                return j({ success: true, device: {} });
            }
            return j([{
                atgamesUniqueId: '8819D107B10040F0',
                atgamesUsername: 'CabinetOwner',
                lastSeenAt: '2026-09-01T12:00:00.000Z',
                targetRoomId: null, targetRoomName: null,
                targetTournamentId: null, targetTournamentName: null,
                globalFallback: true,
                ...opts.device,
            }]);
        }
        // The REAL shape of /api/me/rooms — `roomId`, not `id`. That is the
        // whole point of this fixture; do not "tidy" it to `id`.
        if (url.includes('/me/rooms')) {
            return j([{
                roomId: ROOM_ID, name: 'RTX_Pinball', slug: 'rtx_pinball',
                logoUrl: null, joinedAt: '2026-01-01T00:00:00.000Z',
                source: 'submission', lastActivityAt: null,
            }]);
        }
        if (url.includes('/tournaments')) return j(opts.tournaments ?? []);
        if (url.includes('/identity/claims')) return j({ aliases: [], pending: [] });
        if (url.includes('/me/profile')) {
            return j({ discordUserId: '123456789012345678', displayName: 'Tester', avatarHash: null, identities: [] });
        }
        if (url.includes('/me/notification-settings')) {
            return j({
                prefs: {},
                types: ['tournamentWin'],
                webPushTypes: [],
                discord: { available: false, reachable: false, via: null, viaRoomName: null, gatewayReady: false, connectAvailable: false, inviteUrl: null },
            });
        }
        return j({});
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    return { fetchMock, patches };
}

function renderPage() {
    return render(
        <MemoryRouter initialEntries={['/account/settings']}>
            <ThemeProvider>
                <ViewerAuthProvider>
                    <AccountSettings />
                </ViewerAuthProvider>
            </ThemeProvider>
        </MemoryRouter>,
    );
}

describe('AccountSettings — Witness cabinet score routing', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
        signIn();
    });

    it('sends the room ID the rooms list gave it, not the room name', async () => {
        const { patches } = stubFetch();
        renderPage();

        // v2.175.0 (W37): no room = All my rooms (the default).
        const picker = await screen.findByDisplayValue('All my rooms');
        await waitFor(() => expect(screen.getByRole('option', { name: 'RTX_Pinball' })).toBeInTheDocument());

        fireEvent.change(picker, { target: { value: ROOM_ID } });

        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0]!.body).toEqual({ roomId: ROOM_ID, tournamentId: null });
        // The name must never travel as an id — that is the exact bug.
        expect(JSON.stringify(patches[0]!.body)).not.toContain('RTX_Pinball');
    });

    it('W37: All my rooms is the default, and Global Scoreboard only is an explicit opt-out it can send', async () => {
        const { patches } = stubFetch();
        renderPage();

        const picker = await screen.findByDisplayValue('All my rooms');
        expect(screen.getByRole('option', { name: 'All my rooms' })).toHaveValue('__all__');
        expect(screen.getByRole('option', { name: 'Global Scoreboard only' })).toHaveValue('__global__');

        fireEvent.change(picker, { target: { value: '__global__' } });
        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0]!.body).toEqual({ roomId: null, tournamentId: null, globalOnly: true });
    });

    it('W136: Nowhere is sent on its own, so the saved target underneath is left alone', async () => {
        const { patches } = stubFetch({ device: { targetRoomId: ROOM_ID, targetRoomName: 'RTX_Pinball' } });
        renderPage();

        const picker = await screen.findByDisplayValue('RTX_Pinball');
        fireEvent.change(picker, { target: { value: '__nowhere__' } });
        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0]!.body).toEqual({ nowhere: true });
    });

    it('W136: a device on Nowhere says so loudly, and any other choice switches it off', async () => {
        const { patches } = stubFetch({ device: { nowhere: true } });
        renderPage();

        const picker = await screen.findByDisplayValue("Nowhere (keep my games private)");
        const note = screen.getByTestId('witness-nowhere');
        expect(note).toHaveTextContent(/are not posted anywhere/);
        expect(note).toHaveTextContent(/only you can see them, post them or delete them/);
        expect(note.className).toContain('text-neon-amber');
        // The other choices' caption would promise the next score counts; here it would not.
        expect(screen.queryByText(/applies to the very next score/)).toBeNull();

        fireEvent.change(picker, { target: { value: '__all__' } });
        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0]!.body).toEqual({ roomId: null, tournamentId: null, globalOnly: false });
    });

    it('W60: shows the build the device reported, as a quiet chip', async () => {
        stubFetch({ device: { appVersion: '1.0.8', appVersionAt: '2026-10-28 22:00:00' } });
        renderPage();
        const chip = await screen.findByTestId('witness-build-chip');
        expect(chip).toHaveTextContent('Witness 1.0.8');
        expect(screen.queryByText(/Witness build unknown/)).toBeNull();
    });

    it('W60: a device that never reported a build reads as unknown, not as an error', async () => {
        stubFetch(); // no appVersion on the fixture device
        renderPage();
        const chip = await screen.findByTestId('witness-build-chip');
        expect(chip).toHaveTextContent('Witness build unknown (before 1.0.8)');
        expect(chip.className).toContain('text-faint');
        expect(chip.className).not.toMatch(/rose|red|amber/);
    });

    it('W33: lists paused rotations, hides finished events, and shows a pointer at one as "(ended)"', async () => {
        stubFetch({
            device: {
                targetRoomId: ROOM_ID, targetRoomName: 'RTX_Pinball',
                targetTournamentId: 'twr', targetTournamentName: 'TWR Tournament #1',
            },
            tournaments: [
                { id: 'grind', name: 'Daily Grind', is_active: 1, event_finished_at: null },
                // Paused: pause only stops rotating, the card still takes scores.
                { id: 'paused', name: 'Paused Weekly', is_active: 0, event_finished_at: null },
                { id: 'twr', name: 'TWR Tournament #1', is_active: 0, format: 'event', event_finished_at: '2026-10-24T23:00:00.000Z' },
            ],
        });
        renderPage();

        await waitFor(() => expect(screen.getByRole('option', { name: 'Daily Grind' })).toBeInTheDocument());
        expect(screen.getByRole('option', { name: 'Paused Weekly' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'TWR Tournament #1' })).toBeNull();
        expect(screen.getByRole('option', { name: 'TWR Tournament #1 (ended)' })).toHaveValue('twr');
        expect(screen.getByText(/TWR Tournament #1 has ended, so any open tournament there/)).toBeInTheDocument();
    });

    it('W105: the section wears the Arcaid Witness identity on any site theme, and loads the kit only while it is here', async () => {
        stubFetch({ device: { watching: 'no', deviceType: 'atgames' } });
        const { unmount } = renderPage();
        const section = await screen.findByTestId('witness-section');
        // A kit panel on a page whose root restates the dark defaults (sb-theme-scope) and maps
        // the site colour tokens onto the kit (aw-island), so a light site theme cannot wash it
        // out. G20: the whole page wears the kit, so the two classes sit on the page root.
        expect(section.className).toContain('aw-panel');
        expect(section.closest('.aw-screen.sb-theme-scope.aw-island')).toBeTruthy();
        expect(section.closest('.aw-layout.aw-web--wide')).toBeTruthy();
        // The page is the ARCAID logo's, not the Witness picture's, and the panel sits in the
        // "Accounts and devices" group, whose chip in the jump list wears the same colour class.
        expect(section.closest('.aw-screen--arcaid')).toBeTruthy();
        const group = section.closest('section.aw-group')!;
        expect(group.id).toBe('group-devices');
        expect(group.className).toContain('aw-group--violet');
        expect(within(group).getByRole('heading', { level: 2, name: 'Accounts and devices' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Accounts and devices' }).className).toContain('aw-group--violet');
        expect(screen.getAllByRole('button', { name: /^(Personal|Scores and tables|Accounts and devices|Notifications|Danger zone)$/ })).toHaveLength(5);
        const heading = screen.getByRole('heading', { name: 'Arcaid Witness devices' });
        expect(heading.className).toContain('aw-label');
        expect(heading.querySelector('img')?.getAttribute('src')).toBe('/aw-theme/assets/logo/arcaid-witness-badge-256.png');
        expect(Array.from(document.head.querySelectorAll('link[data-aw-theme]')).map(l => l.getAttribute('href'))).toEqual([
            '/aw-theme/aw-theme.css?v=8', '/aw-theme/aw-theme-ext.css?v=8', '/aw-theme/aw-web.css?v=8',
        ]);
        // Status words carry the kit roles: a device that is not watching is a red problem.
        expect((await screen.findByText(/Not watching./)).className).toContain('text-rose-400');
        unmount();
        expect(document.head.querySelectorAll('link[data-aw-theme]').length).toBe(0);
    });
});
