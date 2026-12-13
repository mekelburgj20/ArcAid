import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StandingsAppealDialog from '../StandingsAppealDialog';
import StandingsBreakdown from '../StandingsBreakdown';
import WitnessRecentPlays from '../WitnessRecentPlays';
import { reasonLines, type RecentPlay } from '../../lib/witnessPlays';
import type { AppealForm, StandingsNote } from '../../lib/standings';

/**
 * B32.3 - a score that was not verified, on the play and in the player's own
 * breakdown, and its appeal. Above all: nobody sends their device's logs to
 * Arcaid support without reading that this is what the button does.
 */

const UNTIL = '2099-01-01T12:00:00.000Z';
const NOTE: StandingsNote = { score_id: 'score-1', reasons: ['physics set 3 is not the table’s own'], appeal: null, appeal_until: UNTIL };
const LOGS = { id: 'a'.repeat(32), status: 'ready' as const, requestedAt: '2026-12-13T10:00:00Z', readyAt: '2026-12-13T10:01:00Z', failReason: null, sharedAt: null };
const FORM: AppealForm = {
    ...NOTE, name: 'Medieval Madness', score: 41234560,
    device: { id: 'dev', name: null, kind: 'pc', state: 'ok', owners: [] }, request: null, bundle: null,
};
const PLAY: RecentPlay = {
    key: 'b', playedAt: '2026-12-13 00:49:04', tableName: 'Medieval Madness (Williams 1997)', score: 41234560, deviceId: 'dev',
    destinations: [
        { status: 'not_counted', tournamentName: 'Weekly', roundNo: null, roomName: 'The Wizard Room', roomSlug: 'w', gameName: 'Medieval Madness', globalGameId: null, reason: 'the runner allows the factory ROM only' },
        { status: 'global', tournamentName: null, roundNo: null, roomName: null, roomSlug: null, gameName: null, globalGameId: 'mm', reason: null },
    ],
    standings: NOTE,
};

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: () => Promise.resolve(body) });
function stub(handler: (url: string, init?: RequestInit) => ReturnType<typeof answer>) {
    const mock = vi.fn((url: string, init?: RequestInit) => Promise.resolve(handler(url, init)));
    vi.stubGlobal('fetch', mock);
    return mock;
}
/** Once the real dialog has taken the stand-in's place: a click in between would land on a button that is gone. */
const openDialog = async (onSent = vi.fn()) => {
    render(<StandingsAppealDialog scoreId="score-1" playerToken="tok" onClose={() => {}} onSent={onSent} />);
    await waitFor(() => expect(screen.getByRole('dialog').hasAttribute('data-open')).toBe(true), { timeout: 15_000 });
    return onSent;
};
const sendButton = () => screen.getByRole('button', { name: /^Send appeal/ }) as HTMLButtonElement;

afterEach(() => { vi.unstubAllGlobals(); });

describe('the reasons on a play', () => {
    it('say which check they come from: Arcaid Points here, the tournament there', async () => {
        stub(() => answer([PLAY]));
        render(<MemoryRouter><WitnessRecentPlays playerToken="tok" /></MemoryRouter>);
        const block = await screen.findByTestId('play-standings');
        expect(block.textContent).toContain('Not verified, so no points in Witness only');
        expect(block.textContent).toContain(NOTE.reasons[0]);
        expect(block.textContent).not.toContain('factory ROM');
        expect(reasonLines(PLAY)).toEqual(["Didn't count in Weekly: the runner allows the factory ROM only"]);
        expect(screen.getByRole('button', { name: 'Appeal Medieval Madness (Williams 1997)' })).toBeTruthy();
    });

    it.each([
        ['pending', null, /You appealed this on .* The Arcaid team will look at it/],
        ['upheld', 'The logs are fine.', /upheld, so this score counts in Witness only. The reason: The logs are fine/],
        ['denied', 'Physics were changed.', /denied. The reason: Physics were changed/],
    ] as const)('an appeal that is %s is said in words, with no second appeal', async (status, reason, text) => {
        stub(() => answer([{ ...PLAY, standings: { ...NOTE, appeal_until: null, appeal: { status, reason, sent_at: '2026-12-13T10:00:00Z', decided_at: null } } }]));
        render(<MemoryRouter><WitnessRecentPlays playerToken="tok" /></MemoryRouter>);
        expect((await screen.findByTestId('appeal-status')).textContent).toMatch(text);
        expect(screen.queryByRole('button', { name: /^Appeal/ })).toBeNull();
        expect(screen.queryByText(NOTE.reasons[0]) === null).toBe(status === 'upheld');
    });

    it('shows no button once the 7 days are over', async () => {
        stub(() => answer([{ ...PLAY, standings: { ...NOTE, appeal_until: null } }]));
        render(<MemoryRouter><WitnessRecentPlays playerToken="tok" /></MemoryRouter>);
        await screen.findByTestId('play-standings');
        expect(screen.queryByRole('button', { name: /^Appeal/ })).toBeNull();
    });
});

it('the player’s own breakdown offers the appeal on each score that was not verified', async () => {
    stub(() => answer({
        player: { user_id: 'me', name: 'Justina', avatar_hash: null, avatar_url: null }, standing: null, best_tables: 20, tables: [],
        not_verified: [{ ...NOTE, global_game_id: 'mm', name: 'Medieval Madness', category: 'simulation', score: 41234560 }],
    }));
    render(
        <MemoryRouter>
            <StandingsBreakdown playerId="me" name="Justina" view={{ scores: 'witness', window: 'all', slice: 'everyone', category: 'all' } as never} playerToken="tok" onClose={() => {}} />
        </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: 'Appeal Medieval Madness' })).toBeTruthy();
});

describe('the appeal', () => {
    it('cannot be sent before the logs are here, and asks the device for them', async () => {
        let asked = false;
        const fetchMock = stub((url, init) => {
            if (url.endsWith('/log-requests') && init?.method === 'POST') { asked = true; return answer({ request: {} }, 201); }
            return answer(asked ? { ...FORM, request: { ...LOGS, status: 'pending', readyAt: null } } : FORM);
        });
        await openDialog();
        fireEvent.click(await screen.findByRole('button', { name: 'Get the logs' }));
        expect(await screen.findByText(/Asked Castcade on that PC for its logs/)).toBeTruthy();
        expect((screen.getByRole('button', { name: 'Waiting for the logs' }) as HTMLButtonElement).disabled).toBe(true);
        expect(sendButton().disabled).toBe(true);
        expect(fetchMock).toHaveBeenCalledWith('/api/me/witness/devices/dev/log-requests', expect.objectContaining({ method: 'POST' }));
    });

    it('says that sending it sends the logs, then sends both with the note', async () => {
        const sent = { ...NOTE, appeal_until: null, appeal: { status: 'pending', sent_at: '2026-12-13T10:00:00Z', decided_at: null, reason: null } };
        const fetchMock = stub((_url, init) => (init?.method === 'POST' ? answer(sent, 201) : answer({ ...FORM, request: LOGS, bundle: LOGS })));
        const onSent = await openDialog();
        expect((await screen.findByTestId('appeal-consent')).textContent)
            .toBe("Sending this appeal also sends the PC's logs to Arcaid support. They cover every recent game on the PC, also those of other people who played on it.");
        expect(sendButton().textContent).toBe('Send appeal and logs');
        fireEvent.change(screen.getByLabelText(/Note/), { target: { value: ' New PC. ' } });
        fireEvent.click(sendButton());
        await waitFor(() => expect(onSent).toHaveBeenCalledWith(sent));
        const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
        expect(post[0]).toBe('/api/me/standings/appeals/score-1');
        expect(JSON.parse(post[1]!.body as string)).toEqual({ log_request_id: LOGS.id, note: 'New PC.' });
    });

    it('does not claim to send logs support already has', async () => {
        stub(() => answer({ ...FORM, request: { ...LOGS, sharedAt: LOGS.readyAt }, bundle: { ...LOGS, sharedAt: LOGS.readyAt } }));
        await openDialog();
        expect((await screen.findByTestId('appeal-consent')).textContent).toContain('already has these logs');
        expect(sendButton().textContent).toBe('Send appeal');
    });

    it.each([
        ['unpaired', { device: { ...FORM.device!, state: 'unpaired' } }, /not paired with your account any more/],
        ['someone else’s device', { device: { ...FORM.device!, kind: 'cabinet', state: 'not_owner', owners: ['Bob', 'Ana'] } }, /Ask Bob or Ana to make you an owner too/],
        ['no device on record', { device: null }, /no record of which device/],
        ['logs from before the game', { request: LOGS }, /from before this game/],
        ['no answer from the device', { request: { ...LOGS, status: 'expired' } }, /Castcade did not answer/],
    ])('%s: says what to do, and nothing can be sent', async (_name, over, text) => {
        stub(() => answer({ ...FORM, ...over }));
        await openDialog();
        expect(await screen.findByText(text as RegExp)).toBeTruthy();
        expect(sendButton().disabled).toBe(true);
        expect(screen.queryByTestId('appeal-consent')).toBeNull();
    });

    it('a score deleted meanwhile is said once, not retried', async () => {
        const fetchMock = stub(() => answer({ error: 'No such score of yours on the Global Scoreboard.', code: 'NOT_FOUND' }, 404));
        await openDialog();
        expect(await screen.findByText('No such score of yours on the Global Scoreboard.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Send appeal/ })).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('shows why the server refused it', async () => {
        stub((_url, init) => (init?.method === 'POST' ? answer({ error: 'Get its logs and try again.' }, 409) : answer({ ...FORM, request: LOGS, bundle: LOGS })));
        await openDialog();
        await screen.findByTestId('appeal-consent');
        fireEvent.click(sendButton());
        expect((await screen.findByRole('alert')).textContent).toBe('Get its logs and try again.');
    });
});
