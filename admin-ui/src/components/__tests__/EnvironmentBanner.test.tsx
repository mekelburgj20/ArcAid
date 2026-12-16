import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import EnvironmentBanner from '../EnvironmentBanner';

// X4 — a copy of Arcaid that is not production says so on every page; the
// server names its copy in GET /api/version (`env`). Production, a failed
// read and an older server (no `env`) show nothing.

function serverSays(body: unknown, ok = true) {
    const fetchMock = vi.fn(() => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    return fetchMock;
}

/** Let the fetch and its state update land before a "nothing shows" check. */
async function settled(fetchMock: ReturnType<typeof serverSays>) {
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/version'));
    await new Promise(r => setTimeout(r, 0));
}

describe('EnvironmentBanner', () => {
    beforeEach(() => vi.restoreAllMocks());
    afterEach(() => vi.unstubAllGlobals());

    it('names a staging copy', async () => {
        serverSays({ version: '2.332.0', commit: null, builtAt: null, env: 'staging' });
        render(<EnvironmentBanner />);
        const banner = await screen.findByTestId('environment-banner');
        await waitFor(() => expect(banner).toHaveTextContent('staging copy · not the live Arcaid'));
        expect(banner).toHaveAttribute('role', 'note');
        // It never takes a click meant for the page under it.
        expect(banner.className).toContain('pointer-events-none');
    });

    it('names a development copy', async () => {
        serverSays({ version: '2.332.0', env: 'development' });
        render(<EnvironmentBanner />);
        await waitFor(() => expect(screen.getByTestId('environment-banner')).toHaveTextContent('development copy'));
    });

    it('shows nothing on production', async () => {
        const f = serverSays({ version: '2.332.0', env: 'production' });
        render(<EnvironmentBanner />);
        await settled(f);
        expect(screen.queryByTestId('environment-banner')).toBeNull();
    });

    it('shows nothing when the server does not say (an older build)', async () => {
        const f = serverSays({ version: '2.331.0', commit: 'abc', builtAt: null });
        render(<EnvironmentBanner />);
        await settled(f);
        expect(screen.queryByTestId('environment-banner')).toBeNull();
    });

    it('shows nothing when the read fails', async () => {
        const f = serverSays({ error: 'boom' }, false);
        render(<EnvironmentBanner />);
        await settled(f);
        expect(screen.queryByTestId('environment-banner')).toBeNull();

        const rejecting = vi.fn(() => Promise.reject(new Error('offline')));
        vi.stubGlobal('fetch', rejecting as unknown as typeof fetch);
        render(<EnvironmentBanner />);
        await waitFor(() => expect(rejecting).toHaveBeenCalled());
        expect(screen.queryByTestId('environment-banner')).toBeNull();
    });
});
