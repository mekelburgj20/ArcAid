import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Tournament } from '../../lib/tournamentFormPayload';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';
import EventRoundsPanel from '../EventRoundsPanel';
import IntegrityPanel from '../IntegrityPanel';
import SeasonPanel from '../SeasonPanel';

/** G23 - the rounds, season and integrity pop-ups: nothing typed in them is lost without a question. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../lib/websocket', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const tournament = {
    id: 't-1', name: 'Dunesday', type: 'EV', mode: 'pinball', cadence: '{}', platform_rules: '{}', is_active: 1,
    format: 'event', rounds: [], season_table_count: 12, poll_picks: 1, atgames_tournament_id: '1170',
} as unknown as Tournament;

const QUESTION = 'Discard your changes?';
const onClose = vi.fn();
const props = () => ({ roomId: 'r', tournament, onClose, toast: vi.fn() });
const answers = (byEnd: Record<string, unknown>) => apiMock.get.mockImplementation((path: string) => {
    const key = Object.keys(byEnd).find(k => path.split('?')[0]!.endsWith(k));
    return Promise.resolve(key ? byEnd[key] : []);
});
const escape = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' });
const questionGone = () => waitFor(() => expect(screen.queryByRole('dialog', { name: QUESTION })).toBeNull());
/** The panel's own Close: the × and the button under the body say the same. */
const pressClose = (name: string) => fireEvent.click(within(screen.getByRole('dialog', { name })).getAllByRole('button', { name: 'Close' }).at(-1)!);

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
    vi.resetAllMocks();
    for (const m of [apiMock.post, apiMock.put, apiMock.patch, apiMock.delete]) m.mockResolvedValue({});
});

describe('EventRoundsPanel', () => {
    const open = async () => {
        answers({ '/tournaments': [tournament] });
        render(<EventRoundsPanel {...props()} roomSlug="r" onChanged={vi.fn()} />);
        await screen.findByText('Nobody has checked in yet.');
    };

    it('closes at once when nothing was typed', async () => {
        await open();
        pressClose('Dunesday');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog', { name: QUESTION })).toBeNull();
    });

    it('asks before it drops a typed player: Cancel keeps it, Discard closes and sends nothing', async () => {
        await open();
        const field = screen.getByPlaceholderText('@username or Discord user ID');
        fireEvent.change(field, { target: { value: '@mox' } });
        escape(field);
        await answerConfirm(QUESTION, 'Cancel');
        await questionGone();
        expect(field).toHaveValue('@mox');
        expect(onClose).not.toHaveBeenCalled();
        escape(field);
        await answerConfirm(QUESTION, 'Discard changes');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(apiMock.post).not.toHaveBeenCalled();
    });

    it('an AtGames id a preview has stored is not an unsaved change', async () => {
        await open();
        apiMock.post.mockResolvedValue({ ingested: 0, duplicates: 0, outOfWindow: 0, unmatchedGame: 0, unlinkedAccounts: 0, unmatchedGameIds: [], dryRun: true, rows: [] });
        fireEvent.change(screen.getByPlaceholderText('AtGames tournament id or invite code'), { target: { value: '2001' } });
        fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
        await screen.findByText(/nothing was saved/);
        pressClose('Dunesday');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });
});

describe('SeasonPanel', () => {
    const open = async () => {
        answers({ '/season/polls': { tournament_id: 't-1', poll_picks: true, table_count: 12, tables_done: 5, paused: false, finished: false, polls: [] }, '/season/candidates': { candidates: [] } });
        render(<SeasonPanel {...props()} onChanged={vi.fn()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'New poll' }));
        return screen.getByLabelText(/^Question/);
    };

    it('an untouched new poll closes at once; a typed one asks first', async () => {
        const field = await open();
        escape(field);
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        fireEvent.change(field, { target: { value: 'Which table?' } });
        pressClose('Dunesday');
        await answerConfirm(QUESTION, 'Cancel');
        await questionGone();
        expect(field).toHaveValue('Which table?');
        expect(onClose).toHaveBeenCalledTimes(1);
        pressClose('Dunesday');
        await answerConfirm(QUESTION, 'Discard changes');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
        expect(apiMock.post).not.toHaveBeenCalled();
    });

    it('stays open while the poll is being saved', async () => {
        const field = await open();
        apiMock.post.mockReturnValue(new Promise(() => {}));
        fireEvent.change(field, { target: { value: 'Which table?' } });
        fireEvent.click(screen.getByRole('button', { name: 'Create draft' }));
        await screen.findByText('Saving…');
        escape(field);
        expect(screen.queryByRole('dialog', { name: QUESTION })).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('IntegrityPanel', () => {
    const NAME = 'Dunesday — Integrity';
    const open = async () => {
        answers({
            '/integrity': { mode: 'open', games: [{ gameId: 'g1', name: 'Taxi', status: 'ACTIVE', requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null, globalGameId: null }] },
            '/evidence': { evidence: [] },
        });
        render(<IntegrityPanel {...props()} />);
        const field = await screen.findByLabelText('Required ROM for Taxi');
        field.focus();
        return field;
    };

    it('Escape over a typed ROM asks, and neither the question nor Discard saves it', async () => {
        const field = await open();
        fireEvent.change(field, { target: { value: 'taxi_l4' } });
        escape(field);
        // The question takes the focus, which blurs the field.
        await waitFor(() => expect(field).not.toHaveFocus());
        await answerConfirm(QUESTION, 'Cancel');
        await questionGone();
        expect(field).toHaveValue('taxi_l4');
        escape(field);
        await answerConfirm(QUESTION, 'Discard changes');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(apiMock.patch).not.toHaveBeenCalled();
    });

    it('leaving the field for Close saves it as before, and does not ask', async () => {
        const field = await open();
        apiMock.patch.mockReturnValue(new Promise(() => {}));
        fireEvent.change(field, { target: { value: 'taxi_l4' } });
        fireEvent.blur(field);
        expect(apiMock.patch).toHaveBeenCalledWith('/rooms/r/tournaments/t-1/games/g1/requirements', { required_rom: 'taxi_l4' });
        pressClose(NAME);
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog', { name: QUESTION })).toBeNull();
    });
});
