import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SubmissionSheet, { type SubmissionTarget } from '../SubmissionSheet';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';
import * as photoNormalize from '../../lib/photoNormalize';
import { CLIPBOARD_REFUSED } from '../../lib/pastePhoto';

/**
 * SubmissionSheet — engine/device derivation + remembered-device restore.
 *
 * Covers only the picker-derivation surface (engine/device option lists,
 * auto-lock, and the `arcaid_last_device` restore). Submit flows, drafts and
 * photo upload are deliberately out of scope for this pass — the picker
 * derivation is where the v2.95.1 regression lived and is the part most
 * likely to silently drift again (see `lib/allowedProvenance.ts`'s own doc
 * comment on why the derivation must never fork).
 *
 * Harness notes:
 *   - SubmissionSheet reads `useViewerAuth()`, so it needs `ViewerAuthProvider`
 *     mounted above it; `signIn()` seeds the same localStorage keys
 *     ViewerAuthContext reads on mount (`arcaid_player_token`/`_user`) —
 *     mirrors the idiom in `pages/__tests__/PicksAlertStates.test.tsx`. A
 *     signed-in viewer is required or the sheet renders the `loginRequired`
 *     phase instead of the form.
 *   - It also renders inside a `role="dialog"`/`<Link>`, hence `MemoryRouter`.
 *   - The only network call the derivation surface makes is
 *     `GET /api/submit/platforms?...`; `renderSheet` stubs it with a
 *     configurable response built by `platformsPayload()`, which mirrors the
 *     exact shape `parseSubmitPlatformsResponse` (lib/allowedProvenance.ts)
 *     expects: `{ platforms, submittable, features, tournamentRules }`.
 */

function b64url(obj: object): string {
    return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fakeJwt(payload: object): string {
    return `${b64url({ alg: 'none' })}.${b64url(payload)}.sig`;
}
function signIn(discordId = '111111111111111111', username = 'Tester') {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    localStorage.setItem('arcaid_player_token', fakeJwt({ discordId, username, avatar: null, exp }));
    localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username, avatar: null }));
}

interface PlatformsPayloadOpts {
    /** Full game platform set before tournament rules; defaults to `submittable`. */
    platforms?: string[];
    submittable?: string[];
    features?: string[];
    excludedEngines?: string[];
    excludedDevices?: string[];
}

/** Builds a `GET /api/submit/platforms` response body. */
function platformsPayload(opts: PlatformsPayloadOpts) {
    const { platforms, submittable = [], features = [], excludedEngines = [], excludedDevices = [] } = opts;
    return {
        platforms: platforms ?? submittable,
        submittable,
        features,
        tournamentRules: {
            engines: { required: [], excluded: excludedEngines },
            devices: { required: [], excluded: excludedDevices },
        },
    };
}

interface RenderOpts {
    target?: Partial<SubmissionTarget>;
    /** Response body for `/api/submit/platforms`. Omit `fail` to succeed with this body. */
    platformsResponse?: object;
    /** When true, the platforms fetch rejects (simulates a network failure). */
    fail?: boolean;
    /** Body for the score POST (`/submit-score/...`) — identity P2's `claimOffer` lives here. */
    submitResponse?: object;
    initialPhoto?: File;
    onScorePosted?: () => void;
    /** Body + status for the identity-claim POST (`/identity/claims`). */
    claimResponse?: { ok?: boolean; body?: object };
    /** B1 - body for `POST .../score-history/:id/also-count`. */
    alsoCountResponse?: object;
}

async function renderSheet(opts: RenderOpts = {}) {
    const target: SubmissionTarget = {
        kind: 'tournament',
        roomId: 'room-1',
        gameName: 'Attack from Mars',
        ...opts.target,
    } as SubmissionTarget;

    const fetchMock = vi.fn((...[url]: [url: string, init?: RequestInit]) => {
        if (url.startsWith('/api/submit/platforms')) {
            if (opts.fail) return Promise.reject(new Error('network failure'));
            return Promise.resolve({
                ok: true,
                status: 200,
                json: () => Promise.resolve(opts.platformsResponse ?? {}),
            });
        }
        if (url.includes('/identity/claims')) {
            const claim = opts.claimResponse ?? {};
            return Promise.resolve({
                ok: claim.ok ?? true,
                status: claim.ok === false ? 409 : 200,
                json: () => Promise.resolve(claim.body ?? {}),
            });
        }
        if (url.includes('/also-count')) {
            return Promise.resolve({
                ok: true,
                status: 200,
                json: () => Promise.resolve(opts.alsoCountResponse ?? { ok: true, results: [] }),
            });
        }
        if (url.includes('/submit-score/')) {
            return Promise.resolve({
                ok: true,
                status: 201,
                json: () => Promise.resolve(opts.submitResponse ?? {}),
            });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const rendered = render(
        <MemoryRouter>
            <ViewerAuthProvider>
                <SubmissionSheet
                    target={target}
                    onClose={() => {}}
                    roomSlug="room-1"
                    initialPhoto={opts.initialPhoto}
                    onScorePosted={opts.onScorePosted}
                />
            </ViewerAuthProvider>
        </MemoryRouter>,
    );
    // The sheet is the Arcaid dialog: wait until its real half has replaced the stand-in.
    await waitForRealDialog();
    return { ...rendered, fetchMock };
}

describe('SubmissionSheet — engine/device derivation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it('v2.95.1 regression: a remembered device the tournament EXCLUDES is not shown or held', async () => {
        signIn();
        localStorage.setItem('arcaid_last_device', 'atgames');
        await renderSheet({
            platformsResponse: platformsPayload({
                submittable: ['vpx'],
                excludedDevices: ['atgames'],
            }),
        });

        // Engine auto-locks (single engine 'vpx') — the device <select> is the
        // only combobox left once that settles.
        await screen.findByText('Visual Pinball X');
        const select = await screen.findByRole('combobox') as HTMLSelectElement;

        // The remembered value must NOT be selected — pre-fix this held
        // 'atgames' even though the option list (rightly) excludes it.
        await waitFor(() => expect(select.value).not.toBe('atgames'));
        expect(select.value).toBe('');
        expect(screen.queryByRole('option', { name: 'AtGames Cabinet' })).not.toBeInTheDocument();
        // The other, non-excluded devices are still offered.
        expect(screen.getByRole('option', { name: 'PC' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'VR Headset' })).toBeInTheDocument();
    });

    it('restores a remembered device that IS allowed', async () => {
        signIn();
        localStorage.setItem('arcaid_last_device', 'pc');
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx'] }),
        });

        await screen.findByText('Visual Pinball X');
        const select = await screen.findByRole('combobox') as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe('pc'));
    });

    /**
     * Engine memory (owner request 2026-08-30). Device has been remembered
     * globally since v2.53.0; engine was never remembered at all, so a player
     * on a multi-engine table re-answered "what produced this score" every
     * time. Same exclusion-filtered option list as the device rule — the
     * v2.95.1 regression above is exactly what a raw membership test
     * reintroduces.
     */
    it('restores a remembered ENGINE when the game offers more than one', async () => {
        signIn();
        localStorage.setItem('arcaid_last_engine', 'fx');
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx', 'fx'] }),
        });

        // Two engines → an engine <select> renders; it is the first combobox.
        const selects = await screen.findAllByRole('combobox');
        await waitFor(() => expect((selects[0] as HTMLSelectElement).value).toBe('fx'));
    });

    it('does NOT restore a remembered engine the tournament excludes', async () => {
        signIn();
        localStorage.setItem('arcaid_last_engine', 'fx');
        await renderSheet({
            platformsResponse: platformsPayload({
                platforms: ['vpx', 'fx', 'fp'],
                submittable: ['vpx', 'fp'],
                excludedEngines: ['fx'],
            }),
        });

        const selects = await screen.findAllByRole('combobox');
        await waitFor(() => expect((selects[0] as HTMLSelectElement).value).toBe(''));
        expect(screen.queryByRole('option', { name: 'Pinball FX' })).not.toBeInTheDocument();
    });

    it('a per-game choice outranks the global one', async () => {
        signIn();
        localStorage.setItem('arcaid_last_engine', 'fx');
        localStorage.setItem('arcaid_last_device', 'pc');
        localStorage.setItem(
            'arcaid_last_provenance:room-1:attack from mars',
            JSON.stringify({ engine: 'vpx', device: 'atgames' }),
        );
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx', 'fx'] }),
        });

        const selects = await screen.findAllByRole('combobox');
        await waitFor(() => expect((selects[0] as HTMLSelectElement).value).toBe('vpx'));
        await waitFor(() => expect((selects[1] as HTMLSelectElement).value).toBe('atgames'));
    });

    it('falls back to the global memory for a game with no per-game record', async () => {
        signIn();
        localStorage.setItem('arcaid_last_engine', 'fx');
        localStorage.setItem(
            'arcaid_last_provenance:room-1:some other table',
            JSON.stringify({ engine: 'vpx' }),
        );
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx', 'fx'] }),
        });

        const selects = await screen.findAllByRole('combobox');
        await waitFor(() => expect((selects[0] as HTMLSelectElement).value).toBe('fx'));
    });

    it('ignores a corrupt per-game record instead of throwing', async () => {
        signIn();
        localStorage.setItem('arcaid_last_engine', 'fx');
        localStorage.setItem('arcaid_last_provenance:room-1:attack from mars', 'not json');
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx', 'fx'] }),
        });

        const selects = await screen.findAllByRole('combobox');
        await waitFor(() => expect((selects[0] as HTMLSelectElement).value).toBe('fx'));
    });

    it('single-engine payload auto-locks the engine to a read-only chip', async () => {
        signIn();
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['vpx'] }),
        });

        expect(await screen.findByText('Visual Pinball X')).toBeInTheDocument();
        expect(screen.getByText('(the only one for this game)')).toBeInTheDocument();
        // No engine dropdown — the chip replaces it.
        expect(screen.queryByText('Choose what you played…')).not.toBeInTheDocument();
    });

    it('single allowed device auto-selects (no dropdown needed)', async () => {
        signIn();
        // engine 'real' → ENGINE_DEVICE_COMPAT.real === ['real_cabinet'] only.
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
        });

        expect(await screen.findByText('Real Cabinet')).toBeInTheDocument();
        expect(screen.getByText('(the only device that runs it)')).toBeInTheDocument();
        expect(screen.queryByText('Choose the device you played on…')).not.toBeInTheDocument();
    });

    it('survives a platforms-fetch failure without crashing — empty-safe engine/device lists', async () => {
        signIn();
        await renderSheet({ fail: true });

        expect(await screen.findByRole('dialog')).toBeInTheDocument();
        expect(await screen.findByText(/Nothing is configured for this game yet/)).toBeInTheDocument();
        // Device section never renders when there are no engine options.
        expect(screen.queryByText('Device')).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    });
});

/**
 * Identity P2 — the success card offers an unclaimed iScored name when the
 * submit response says the recorded name already carries synced scores in the
 * room. Accepting files a claim; "Not me" is remembered per room + name so the
 * prompt never nags on later submissions.
 */
describe('SubmissionSheet — identity claim offer (P2)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    const OFFER = { iscoredUsername: 'ChalataLove', syncScoreCount: 4 };

    /** Fills the form and submits — engine/device auto-lock on a `real` payload. */
    async function submitScore() {
        await screen.findByText('Real Cabinet');
        fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '4200' } });
        fireEvent.click(screen.getByRole('button', { name: 'Submit Score' }));
    }

    async function renderWithOffer(opts: Omit<RenderOpts, 'platformsResponse' | 'submitResponse'> = {}) {
        return renderSheet({
            ...opts,
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'ChalataLove', claimOffer: OFFER },
        });
    }

    it('prompts with the synced name when the submit response carries an offer', async () => {
        signIn();
        await renderWithOffer();
        await submitScore();

        expect(await screen.findByText(/There are already scores here under/)).toBeInTheDocument();
        expect(screen.getByText('ChalataLove')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Yes — link it to my account/ })).toBeInTheDocument();
    });

    it('no prompt when the response carries no offer', async () => {
        signIn();
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', claimOffer: null },
        });
        await submitScore();

        expect(await screen.findByText('Score submitted!')).toBeInTheDocument();
        expect(screen.queryByText(/There are already scores here under/)).not.toBeInTheDocument();
    });

    it('"Yes" posts the claim and reports the auto-approval', async () => {
        signIn();
        const { fetchMock } = await renderWithOffer({
            claimResponse: { body: { result: 'auto_approved', matchedOn: 'your account username' } },
        });
        await submitScore();

        fireEvent.click(await screen.findByRole('button', { name: /Yes — link it to my account/ }));

        expect(await screen.findByText('Linked — that matched your account username.')).toBeInTheDocument();
        const claimCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/identity/claims'));
        expect(claimCall).toBeTruthy();
        expect(String(claimCall![0])).toBe('/api/rooms/room-1/identity/claims');
        const init = claimCall![1] as RequestInit;
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body as string)).toEqual({ iscoredUsername: 'ChalataLove' });
    });

    it('a refused claim shows the server message', async () => {
        signIn();
        await renderWithOffer({ claimResponse: { ok: false, body: { error: 'That name is already linked to another account.' } } });
        await submitScore();

        fireEvent.click(await screen.findByRole('button', { name: /Yes — link it to my account/ }));

        expect(await screen.findByText('That name is already linked to another account.')).toBeInTheDocument();
    });

    it('"Not me" hides the prompt and remembers the refusal', async () => {
        signIn();
        await renderWithOffer();
        await submitScore();

        fireEvent.click(await screen.findByRole('button', { name: 'Not me' }));

        await waitFor(() =>
            expect(screen.queryByText(/There are already scores here under/)).not.toBeInTheDocument());
        expect(localStorage.getItem('arcaid_claim_offer_dismissed:room-1:chalatalove')).toBeTruthy();
    });

    it('a previously dismissed name never prompts again', async () => {
        signIn();
        localStorage.setItem('arcaid_claim_offer_dismissed:room-1:chalatalove', new Date().toISOString());
        await renderWithOffer();
        await submitScore();

        expect(await screen.findByText('Score submitted!')).toBeInTheDocument();
        expect(screen.queryByText(/There are already scores here under/)).not.toBeInTheDocument();
    });
});

/**
 * Owner field report (2026-08-11) — unsupported photo formats (e.g. an
 * iPhone's `image/heic` camera default) attempt a client-side JPEG re-encode
 * via `lib/photoNormalize.ts`'s `normalizePhotoFile`. jsdom has no real
 * `<canvas>`, so these tests mock `normalizePhotoFile` itself rather than
 * exercising the real conversion — the module's own test file
 * (`lib/__tests__/photoNormalize.test.ts`) covers the decision logic, and this
 * covers the component wiring: success sets the preview, failure shows the
 * inline error and leaves no file selected.
 */
describe('SubmissionSheet — photo format handling', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    function selectPhoto(container: HTMLElement, file: File) {
        // The sheet is portalled to <body>, outside `container`.
        const input = container.ownerDocument.querySelector('input[type="file"]') as HTMLInputElement;
        fireEvent.change(input, { target: { files: [file] } });
        return input;
    }

    it('a successfully-normalized photo sets the preview (no error shown)', async () => {
        signIn();
        const jpeg = new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
        vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValue(jpeg);
        const { container } = await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
        });
        await screen.findByText('Real Cabinet');

        selectPhoto(container, new File(['x'], 'IMG_0001.heic', { type: 'image/heic' }));

        await screen.findByAltText('Score photo');
        expect(screen.queryByText(/format isn't supported/i)).not.toBeInTheDocument();
    });

    it('a photo that fails normalization shows the inline unsupported-format error, not a preview', async () => {
        signIn();
        vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValue(null);
        const { container } = await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
        });
        await screen.findByText('Real Cabinet');

        selectPhoto(container, new File(['x'], 'IMG_0002.heic', { type: 'image/heic' }));

        expect(await screen.findByText("That photo format isn't supported — please use a PNG or JPEG.")).toBeInTheDocument();
        expect(screen.queryByAltText('Score photo')).not.toBeInTheDocument();
    });
});

/**
 * B19 - the photo that comes in without a file picker: handed over by `/share`,
 * the Paste a photo button, and Ctrl+V. All three go through the same
 * `normalizePhotoFile` as a picked one.
 */
describe('SubmissionSheet — a photo handed over or pasted (B19)', () => {
    const jpeg = new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
    const heic = new File(['x'], 'IMG_0003.heic', { type: 'image/heic' });
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
        signIn();
    });
    afterEach(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    });
    const clipboard = (read: () => Promise<unknown>) =>
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { read } });
    const ready = async (opts: RenderOpts = {}) => {
        const view = await renderSheet({ platformsResponse: platformsPayload({ submittable: ['real'] }), ...opts });
        await screen.findByText('Real Cabinet');
        return view;
    };
    function pasteImage() {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.assign(event, { clipboardData: { files: [heic], items: [] } });
        fireEvent(document.activeElement ?? document.body, event);
    }

    it('opens with the photo it was handed, normalized', async () => {
        const normalize = vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValue(jpeg);
        await ready({ initialPhoto: heic });
        expect(await screen.findByAltText('Score photo')).toBeInTheDocument();
        expect(normalize).toHaveBeenCalledWith(heic);
    });

    it('the Paste a photo button attaches the copied image', async () => {
        vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValue(jpeg);
        clipboard(async () => [{ types: ['image/png'], getType: async () => new Blob(['p'], { type: 'image/png' }) }]);
        await ready();
        fireEvent.click(screen.getByRole('button', { name: 'Paste a photo' }));
        expect(await screen.findByAltText('Score photo')).toBeInTheDocument();
    });

    it('says so when the clipboard is refused, and has no button where the browser cannot paste', async () => {
        clipboard(async () => { throw new DOMException('no', 'NotAllowedError'); });
        const view = await ready();
        fireEvent.click(screen.getByRole('button', { name: 'Paste a photo' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(CLIPBOARD_REFUSED);
        view.unmount();

        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        await ready();
        expect(screen.queryByRole('button', { name: 'Paste a photo' })).toBeNull();
    });

    it('takes Ctrl+V, but never while the score is being typed', async () => {
        vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValue(jpeg);
        await ready();
        screen.getByPlaceholderText('0').focus();
        pasteImage();
        expect(screen.queryByAltText('Score photo')).toBeNull();
        screen.getByRole('button', { name: /Choose photo/ }).focus();
        pasteImage();
        expect(await screen.findByAltText('Score photo')).toBeInTheDocument();
    });

    it('tells the caller the score is in before Done is pressed', async () => {
        const onScorePosted = vi.fn();
        await ready({ onScorePosted, submitResponse: { displayName: 'Tester' } });
        fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '4200' } });
        fireEvent.click(screen.getByRole('button', { name: 'Submit Score' }));
        await screen.findByText('Score submitted!');
        expect(onScorePosted).toHaveBeenCalledTimes(1);
    });
});

/**
 * v2.155.1 — a `tournament` target carrying `gameId` (the card the player is
 * actually looking at) threads it onto the POST, so the server's
 * `SubmissionGameResolver` can skip the name lookup entirely instead of
 * risking a room's ambiguous-active-games case. A target with no `gameId`
 * (older callers) must NOT send the field at all.
 */
describe('SubmissionSheet — gameId threading (v2.155.1)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    async function submitScore() {
        await screen.findByText('Real Cabinet');
        fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '4200' } });
        fireEvent.click(screen.getByRole('button', { name: 'Submit Score' }));
    }

    it('sends gameId in the FormData when the target carries one', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            target: { gameId: 'game-123' },
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', claimOffer: null },
        });
        await submitScore();

        await screen.findByText('Score submitted!');
        const submitCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/submit-score/'));
        expect(submitCall).toBeTruthy();
        const body = submitCall![1]!.body as FormData;
        expect(body.get('gameId')).toBe('game-123');
    });

    it('omits gameId entirely when the target has none', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', claimOffer: null },
        });
        await submitScore();

        await screen.findByText('Score submitted!');
        const submitCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/submit-score/'));
        expect(submitCall).toBeTruthy();
        const body = submitCall![1]!.body as FormData;
        expect(body.get('gameId')).toBeNull();
    });

    /**
     * v2.155.2 — the picker resolver call (`GET /api/submit/platforms`) needs
     * the SAME `gameId` hint so it narrows against the card's own tournament
     * instead of a room's ambiguous-active-games default (see
     * `SubmissionGameResolver.ts`).
     */
    it('sends gameId as a query param on the platforms fetch when the target carries one', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            target: { gameId: 'game-456' },
            platformsResponse: platformsPayload({ submittable: ['real'] }),
        });
        await screen.findByText('Real Cabinet');

        const platformsCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/api/submit/platforms'));
        expect(platformsCall).toBeTruthy();
        const url = new URL(String(platformsCall![0]), 'http://localhost');
        expect(url.searchParams.get('gameId')).toBe('game-456');
    });

    it('omits gameId from the platforms fetch when the target has none', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
        });
        await screen.findByText('Real Cabinet');

        const platformsCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/api/submit/platforms'));
        expect(platformsCall).toBeTruthy();
        const url = new URL(String(platformsCall![0]), 'http://localhost');
        expect(url.searchParams.has('gameId')).toBe(false);
    });
});

describe('SubmissionSheet — kept-off-Global note (B27)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    async function submit(tick: boolean) {
        signIn();
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester' },
        });
        await screen.findByText('Real Cabinet');
        fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '4200' } });
        if (tick) fireEvent.click(screen.getByLabelText(/Don't post this score to the global Arcaid scoreboard/));
        fireEvent.click(screen.getByRole('button', { name: 'Submit Score' }));
        await screen.findByText('Score submitted!');
    }

    it('shows the note, linked to Account settings, after a submit with the box ticked', async () => {
        await submit(true);
        expect(screen.getByTestId('kept-off-global-note')).toHaveTextContent('Kept off the Global Scoreboard.');
        expect(screen.getByRole('link', { name: 'Account settings' })).toHaveAttribute('href', '/account/settings#global-sharing');
    });

    it('shows no note when the box was not ticked', async () => {
        await submit(false);
        expect(screen.queryByTestId('kept-off-global-note')).not.toBeInTheDocument();
    });
});

describe('SubmissionSheet — a card that takes no typed score (W146)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    const REASON = 'This tournament is Sanctioned: it takes only scores recorded by Arcaid Witness or Castcade, not typed scores.';

    it('shows the reason in place of the form, with no Submit button and nothing posted', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            platformsResponse: {
                ...platformsPayload({ submittable: ['vpx'] }),
                typedRefusal: { code: 'SANCTIONED_TYPED_REFUSED', message: REASON },
            },
        });
        expect(await screen.findByText(REASON)).toBeInTheDocument();
        expect(screen.getByTestId('typed-refusal')).toHaveTextContent('not from this form');
        expect(screen.queryByRole('button', { name: 'Submit Score' })).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('0')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/submit-score/'))).toBe(false);
    });

    it('keeps the form when the card takes a typed score', async () => {
        signIn();
        await renderSheet({
            platformsResponse: { ...platformsPayload({ submittable: ['vpx'] }), typedRefusal: null },
        });
        await screen.findByText('Visual Pinball X');
        expect(screen.queryByTestId('typed-refusal')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Submit Score' })).toBeInTheDocument();
    });
});

/**
 * B1 (ADR 0054) - "Also count this score in:". The submit response lists the
 * other Open-play tournaments this score may also count in; the success card
 * offers each with its box ticked, and Confirm posts the ticked ones and shows
 * each tournament's answer.
 */
describe('SubmissionSheet — also count this score in (B1)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    const ELIGIBLE = [
        { tournamentId: 't-b', tournamentName: 'Weekly B', gameId: 'g-b', gameName: 'Attack from Mars', roundNo: null },
        { tournamentId: 't-c', tournamentName: 'Monthly Marathon of Very Long Tournament Names', gameId: 'g-c', gameName: 'Attack from Mars', roundNo: null },
    ];

    async function submitScore() {
        await screen.findByText('Real Cabinet');
        fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '4200' } });
        fireEvent.click(screen.getByRole('button', { name: 'Submit Score' }));
    }

    it('offers every eligible tournament ticked, posts the ticked ones, and shows each answer', async () => {
        signIn();
        const { fetchMock } = await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', claimOffer: null, alsoCount: { historyId: 42, eligible: ELIGIBLE } },
            alsoCountResponse: {
                ok: true,
                results: [
                    { tournamentId: 't-b', tournamentName: 'Weekly B', status: 'counted', historyId: 43 },
                ],
            },
        });
        await submitScore();

        expect(await screen.findByText('Also count this score in:')).toBeInTheDocument();
        const boxes = screen.getAllByRole('checkbox', { name: /Weekly B|Monthly Marathon/ }) as HTMLInputElement[];
        expect(boxes).toHaveLength(2);
        expect(boxes.every(b => b.checked)).toBe(true);
        // The long name is shown whole.
        expect(screen.getByText('Monthly Marathon of Very Long Tournament Names')).toBeInTheDocument();

        // Untick the second; the button follows the count.
        fireEvent.click(screen.getByRole('checkbox', { name: /Monthly Marathon/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Count it there too' }));

        expect(await screen.findByText(': counted')).toBeInTheDocument();
        const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/also-count'));
        expect(String(call![0])).toBe('/api/rooms/room-1/score-history/42/also-count');
        expect(JSON.parse(String(call![1]!.body))).toEqual({ tournamentIds: ['t-b'] });
    });

    it('shows a refusal with its reason', async () => {
        signIn();
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', alsoCount: { historyId: 42, eligible: ELIGIBLE.slice(0, 1) } },
            alsoCountResponse: {
                ok: true,
                results: [{ tournamentId: 't-b', tournamentName: 'Weekly B', status: 'refused', reason: 'That table is not open there any more.' }],
            },
        });
        await submitScore();
        fireEvent.click(await screen.findByRole('button', { name: 'Count it there too' }));
        expect(await screen.findByText(/not counted\. That table is not open there any more\./)).toBeInTheDocument();
    });

    it('no offer when nothing else is eligible', async () => {
        signIn();
        await renderSheet({
            platformsResponse: platformsPayload({ submittable: ['real'] }),
            submitResponse: { displayName: 'Tester', alsoCount: { historyId: 42, eligible: [] } },
        });
        await submitScore();
        expect(await screen.findByText('Score submitted!')).toBeInTheDocument();
        expect(screen.queryByText('Also count this score in:')).not.toBeInTheDocument();
    });
});
