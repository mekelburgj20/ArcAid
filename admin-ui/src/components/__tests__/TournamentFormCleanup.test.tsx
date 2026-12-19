import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import TournamentFormFields from '../TournamentForm';
import { defaultFormState, parseCleanupRule, type TournamentFormState } from '../tournamentFormState';
import { toPayload } from '../../lib/tournamentFormPayload';

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(() => Promise.resolve([])) } }));

/** F1 — "Never delete from iScored" beside the other cleanup choices. */
function Harness() {
  const [state, setState] = useState<TournamentFormState>({ ...defaultFormState, name: 'Shared Grind', type: 'DG' });
  return (
    <>
      <TournamentFormFields state={state} set={(field, value) => setState(s => ({ ...s, [field]: value }))} platforms={[]} roomId="r1" />
      <output data-testid="rule">{JSON.stringify(toPayload(state).cleanup_rule)}</output>
    </>
  );
}

describe('Completed Game Cleanup', () => {
  it('offers never, explains it, and saves it without leftovers of another mode', () => {
    render(<Harness />);
    const select = screen.getByLabelText('Completed Game Cleanup');
    fireEvent.change(select, { target: { value: 'scheduled' } });
    fireEvent.change(select, { target: { value: 'never' } });
    expect(screen.getByRole('option', { name: 'Never delete from iScored' })).toBeInTheDocument();
    expect(screen.getByText(/stay on iScored for good/)).toBeInTheDocument();
    expect(screen.getByTestId('rule')).toHaveTextContent('{"mode":"never"}');
  });

  it('reads a stored never back', () => {
    expect(parseCleanupRule('{"mode":"never"}')).toEqual({ mode: 'never' });
  });
});
