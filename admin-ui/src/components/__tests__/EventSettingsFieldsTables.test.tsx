import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { defaultEventState, type EventFormState } from '../../lib/eventTime';

/**
 * A21 (owner 2026-12-15) — a round holds several tables sharing its window,
 * and an event is scored with the Rankings page's methods. The raw-score
 * methods are offered only when every table is the same game, or when the
 * saved event already uses one.
 */

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { get: getMock, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const { default: EventSettingsFields } = await import('../EventSettingsFields');

let latest: EventFormState;
function Harness({ initial, lockedRounds }: { initial: Partial<EventFormState>; lockedRounds?: number[] }) {
    const [state, setState] = useState<EventFormState>({ ...defaultEventState, ...initial });
    const onChange = (next: EventFormState) => { latest = next; setState(next); };
    return <EventSettingsFields state={state} onChange={onChange} roomId="room-1" lockedRounds={lockedRounds} />;
}

const round = (roundNo: number, gameNames: string[], day = 15) => ({
    roundNo, gameNames, startLocal: `2026-12-${day}T18:00`, endLocal: `2026-12-${day}T20:00`,
});

const methodOptions = () => Array.from((screen.getByLabelText(/^Ranking/) as HTMLSelectElement).options).map(o => o.value);

beforeEach(() => {
    getMock.mockReset().mockResolvedValue([]);
});

describe('event round tables (A21)', () => {
    it('adds and removes tables within a round; one table has no remove button', () => {
        render(<Harness initial={{ rounds: [round(1, ['Dune'])] }} />);
        const card = screen.getByTestId('event-round-draft');
        expect(within(card).queryByRole('button', { name: /Remove table/ })).toBeNull();

        fireEvent.click(within(card).getByRole('button', { name: '+ Add table' }));
        expect(latest.rounds[0]!.gameNames).toEqual(['Dune', '']);
        expect(within(card).getAllByPlaceholderText('Search the catalogue')).toHaveLength(2);
        expect(within(card).getByText('Tables (2)')).toBeInTheDocument();

        fireEvent.change(within(card).getAllByPlaceholderText('Search the catalogue')[1]!, { target: { value: 'Congo' } });
        expect(latest.rounds[0]!.gameNames).toEqual(['Dune', 'Congo']);

        fireEvent.click(within(card).getByRole('button', { name: 'Remove table 1 from round 1' }));
        expect(latest.rounds[0]!.gameNames).toEqual(['Congo']);
    });

    it('stops offering + Add table at 20 tables', () => {
        const twenty = Array.from({ length: 20 }, (_, i) => `Table ${i + 1}`);
        render(<Harness initial={{ rounds: [round(1, twenty)] }} />);
        expect(screen.queryByRole('button', { name: '+ Add table' })).toBeNull();
    });

    it('"Same tables for all rounds" copies the first round\'s tables to every unlocked round, and keeps them in step', () => {
        render(<Harness initial={{ rounds: [round(1, ['Dune', 'Congo']), round(2, ['Taxi'], 16), round(3, ['Jaws'], 17)] }} lockedRounds={[3]} />);
        fireEvent.click(screen.getByLabelText('Same tables for all rounds'));
        expect(latest.rounds.map(r => r.gameNames)).toEqual([['Dune', 'Congo'], ['Dune', 'Congo'], ['Jaws']]);

        const [first] = screen.getAllByTestId('event-round-draft');
        fireEvent.click(within(first!).getByRole('button', { name: '+ Add table' }));
        expect(latest.rounds.map(r => r.gameNames)).toEqual([['Dune', 'Congo', ''], ['Dune', 'Congo', ''], ['Jaws']]);
    });

    it('a locked round lists its tables read-only', () => {
        render(<Harness initial={{ rounds: [round(1, ['Dune', 'Congo'])] }} lockedRounds={[1]} />);
        const card = screen.getByTestId('event-round-draft');
        expect(within(card).queryByPlaceholderText('Search the catalogue')).toBeNull();
        expect(within(card).getByText('Dune')).toBeInTheDocument();
        expect(within(card).queryByRole('button', { name: '+ Add table' })).toBeNull();
    });
});

describe('event scoring (A21)', () => {
    it('offers the four Rankings methods, and the raw ones only when every table is the same game', () => {
        const { unmount } = render(<Harness initial={{ rounds: [round(1, ['Dune', 'Congo'])] }} />);
        expect(methodOptions()).toEqual(['max_10', 'average_rank', 'best_game_papa', 'best_game_linear']);
        expect((screen.getByLabelText(/^Ranking/) as HTMLSelectElement).value).toBe('best_game_papa');
        unmount();

        render(<Harness initial={{ rounds: [round(1, ['Dune']), round(2, ['dune'], 16)] }} />);
        expect(methodOptions()).toEqual(['max_10', 'average_rank', 'best_game_papa', 'best_game_linear', 'best', 'sum', 'average']);
    });

    it('keeps a saved raw method on offer for an event with mixed tables, and warns', () => {
        render(<Harness initial={{ aggregateMethod: 'sum', savedAggregateMethod: 'sum', rounds: [round(1, ['Dune', 'Congo'])] }} />);
        expect(methodOptions()).toContain('sum');
        expect(methodOptions()).toContain('best');
        expect(screen.getByTestId('event-raw-mixed')).toBeInTheDocument();
    });

    it('shows only the fields the chosen method reads', () => {
        render(<Harness initial={{ rounds: [round(1, ['Dune', 'Congo'])] }} />);
        const select = screen.getByLabelText(/^Ranking/);
        // PAPA: tables that count + tie-breaker.
        expect(screen.getByLabelText(/^Tables that count/)).toBeInTheDocument();
        expect(screen.queryByLabelText(/^Minimum tables/)).toBeNull();
        expect(screen.queryByLabelText(/^Top value/)).toBeNull();
        expect(screen.getByLabelText(/^Tie-breaker/)).toBeInTheDocument();

        fireEvent.change(select, { target: { value: 'average_rank' } });
        expect(screen.getByLabelText(/^Minimum tables/)).toBeInTheDocument();

        fireEvent.change(select, { target: { value: 'best_game_linear' } });
        expect(screen.getByLabelText(/^Top value/)).toHaveValue(100);
        fireEvent.change(screen.getByLabelText(/^Top value/), { target: { value: '50' } });
        expect(latest.pointsTop).toBe(50);

        fireEvent.change(screen.getByLabelText(/^Tables that count/), { target: { value: '3' } });
        expect(latest.bestN).toBe(3);
        fireEvent.change(screen.getByLabelText(/^Tables that count/), { target: { value: '' } });
        expect(latest.bestN).toBe(0);

        fireEvent.change(screen.getByLabelText(/^Tie-breaker/), { target: { value: 'best_finish' } });
        expect(latest.tieBreak).toBe('best_finish');
    });

    it('describes each method in the Rankings page\'s own words', () => {
        render(<Harness initial={{ rounds: [round(1, ['Dune', 'Congo'])] }} />);
        expect(screen.getByText(/1st: 100, 2nd: 90, 3rd: 85/)).toBeInTheDocument();
    });
});
