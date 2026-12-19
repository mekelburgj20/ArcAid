import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import RemoveTableDialog from '../RemoveTableDialog';
import RoomScoresView from '../RoomScoresView';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/** B22 - Remove game with its scores, and "Remove this table" on a name-only Room Scores card. */

const PREVIEW = {
    gameName: 'Taxi', scores: 12, players: 4, photos: 1, globalCopies: 3, kept: 2, statsOnly: 0,
    tournaments: [], sharedBy: [], check: 'abc',
};

type Answer = { status?: number; body: unknown };
/** Answers by method; a list is used up in order, the last one staying. */
function stub(answers: { GET?: Answer[]; DELETE?: Answer[]; cards?: unknown[] }) {
    const calls: Array<{ method: string; url: string; auth?: string }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET') as 'GET' | 'DELETE';
        const reply = ({ status = 200, body }: Answer) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
        if (url.includes('/room-scores')) return reply({ body: { data: answers.cards ?? [], total: answers.cards?.length ?? 0, hasMore: false } });
        if (!url.includes('/admin/')) return reply({ body: {} });
        calls.push({ method, url, auth: (init?.headers as Record<string, string>)?.Authorization });
        const list = answers[method]!;
        return reply(list.length > 1 ? list.shift()! : list[0]!);
    }) as unknown as typeof fetch);
    return calls;
}

const show = (props: Partial<Parameters<typeof RemoveTableDialog>[0]> = {}) => {
    const onRemoved = vi.fn();
    render(<RemoveTableDialog roomId="r1" gameId="g1" gameName="Taxi" title="Taxi" onClose={vi.fn()} onRemoved={onRemoved} {...props} />);
    return onRemoved;
};

const openDialog = async () => { await waitForRealDialog(); return screen.getByRole('dialog'); };

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe('Remove game', () => {
    it('keeps the scores by default: nothing is counted and the plain delete is sent', async () => {
        const calls = stub({ DELETE: [{ body: { success: true } }] });
        const onRemoved = show();
        const dialog = await openDialog();
        expect(within(dialog).getByRole('checkbox')).not.toBeChecked();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Remove game' }));
        await waitFor(() => expect(onRemoved).toHaveBeenCalledWith('Removed Taxi'));
        expect(calls.map(c => `${c.method} ${c.url}`)).toEqual(['DELETE /api/rooms/r1/admin/games/g1']);
    });

    it('ticked, it names what goes and what stays, and sends the check back', async () => {
        const calls = stub({ GET: [{ body: PREVIEW }], DELETE: [{ body: { success: true } }] });
        const onRemoved = show();
        const dialog = await openDialog();
        fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Also delete every score and photo' }));
        const go = await within(dialog).findByRole('button', { name: 'Remove game and 12 scores' });
        expect(within(dialog).getAllByRole('listitem').map(li => li.textContent)).toEqual([
            '12 scores by 4 players', '1 photo', '3 copies on the Global Scoreboard',
        ]);
        expect(dialog).toHaveTextContent('2 other scores under this name stay');
        fireEvent.click(go);
        await waitFor(() => expect(onRemoved).toHaveBeenCalledWith('Removed Taxi and 12 scores'));
        expect(calls.at(-1)!.url).toBe('/api/rooms/r1/admin/games/g1?scores=delete&check=abc');
    });

    it('a refusal shows the reason and the new numbers', async () => {
        stub({
            GET: [{ body: PREVIEW }, { body: { ...PREVIEW, scores: 13, check: 'def' } }],
            DELETE: [{ status: 409, body: { error: 'The scores changed since you opened this, so nothing was deleted.' } }],
        });
        const onRemoved = show();
        const dialog = await openDialog();
        fireEvent.click(within(dialog).getByRole('checkbox'));
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove game and 12 scores' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('nothing was deleted');
        expect(await within(dialog).findByRole('button', { name: 'Remove game and 13 scores' })).toBeEnabled();
        expect(onRemoved).not.toHaveBeenCalled();
    });

    it('cannot be confirmed while the count is unknown', async () => {
        stub({ GET: [{ status: 500, body: {} }, { body: PREVIEW }] });
        show();
        const dialog = await openDialog();
        fireEvent.click(within(dialog).getByRole('checkbox'));
        expect(await within(dialog).findByText('Could not count the scores.')).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Remove game' })).toBeDisabled();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
        expect(await within(dialog).findByRole('button', { name: 'Remove game and 12 scores' })).toBeEnabled();
    });
});

describe('Remove this table (Room Scores)', () => {
    const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
    const signIn = (claims: object) => {
        const token = `${b64({ alg: 'none' })}.${b64({ discordId: '1', username: 'A', exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}.s`;
        localStorage.setItem('arcaid_player_token', token);
        localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: '1', username: 'A', avatar: null }));
        return token;
    };
    const card = (gameName: string, nameOnly: boolean) => ({
        gameId: gameName, gameName, tournamentName: '', tournamentType: '', imageUrl: null, gameStatus: 'COMPLETED', catalogueStyleId: null,
        logoStyleId: null, bgStyleId: null, styleHeaderDisabled: false, rankings: [], globalGameId: null,
        lastPlayed: '2026-01-01T00:00:00Z', playerCount: 1, totalScores: 1, nameOnly,
    });
    const view = () => render(
        <MemoryRouter><ViewerAuthProvider>
            <RoomScoresView roomId="r1" slug="room" config={{ SCOREBOARD_STYLE: 'arcade' }} roomName="Room" />
        </ViewerAuthProvider></MemoryRouter>,
    );
    const cards = [card('Taxi', true), card('Whirlwind', false)];

    it('is on name-only cards only, and deletes with the viewer\'s own token', async () => {
        const token = signIn({ role: 'room_admin', gameRoomIds: ['r1'] });
        const calls = stub({
            cards, GET: [{ body: { ...PREVIEW, kept: 0, tournaments: ['Daily Grind', null], sharedBy: ['Taxi, Williams 1988', 'Taxi, Other 1970'] } }],
            DELETE: [{ body: { success: true } }],
        });
        view();
        // In the card's pop-up, never on the card; not for a table the room still has.
        const open = async (title: string) => {
            fireEvent.click((await screen.findAllByText(title))[0]!);
            return await screen.findByRole('dialog', { name: title });
        };
        await open('Whirlwind');
        expect(screen.queryByRole('button', { name: 'Remove this table' })).toBeNull();
        fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.queryByRole('button', { name: 'Remove this table' })).toBeNull();
        await open('Taxi');
        fireEvent.click(await screen.findByRole('button', { name: 'Remove this table' }));
        const dialog = await openDialog();
        const go = await within(dialog).findByRole('button', { name: 'Delete 12 scores' });
        expect(dialog).toHaveTextContent('Played in Daily Grind and a tournament that was deleted.');
        expect(dialog).toHaveTextContent('Taxi, Williams 1988; Taxi, Other 1970');
        expect(within(dialog).queryByRole('checkbox')).toBeNull();
        fireEvent.click(go);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(calls.map(c => [c.method, c.url, c.auth])).toEqual([
            ['GET', '/api/rooms/r1/admin/name-only-table?name=Taxi', `Bearer ${token}`],
            ['DELETE', '/api/rooms/r1/admin/name-only-table?name=Taxi&check=abc', `Bearer ${token}`],
        ]);
    });

    it.each([
        ['a player', { role: 'player', gameRoomIds: [] }],
        ['another room\'s admin', { role: 'room_admin', gameRoomIds: ['r2'] }],
    ])('is not offered to %s', async (_who, claims) => {
        signIn(claims);
        stub({ cards });
        view();
        fireEvent.click((await screen.findAllByText('Taxi'))[0]!);
        expect(await screen.findByRole('dialog', { name: 'Taxi' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Remove this table' })).toBeNull();
    });
});
