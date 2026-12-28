import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import TournamentFormFields from '../TournamentForm';
import { defaultFormState, type TournamentFormState } from '../tournamentFormState';
import { toPayload } from '../../lib/tournamentFormPayload';
import { defaultSanctionedRules, getIntegrityErrors } from '../../lib/integrityForm';

/**
 * Integrity section (v2.166.0, ADR 0027; Castcade ADR 0005).
 *
 * Locks: Open play is the default; both modes show the rules with the server's
 * defaults, Open play as "Flag on these" (W124); the payload always carries
 * `integrity_mode` and the FULL rule set in both modes; a mistyped hash is
 * reported and gates the save (the server would silently drop it).
 */

function Harness({ initial }: { initial?: Partial<TournamentFormState> }) {
  const [state, setState] = useState<TournamentFormState>({ ...defaultFormState, ...initial });
  return (
    <>
      <TournamentFormFields
        state={state}
        set={(field, value) => setState(s => ({ ...s, [field]: value }))}
        platforms={[]}
      />
      <pre data-testid="payload">{JSON.stringify(toPayload(state))}</pre>
      <pre data-testid="errors">{JSON.stringify(getIntegrityErrors(state.sanctionedRules))}</pre>
    </>
  );
}

const payload = () => JSON.parse(screen.getByTestId('payload').textContent || '{}');
const errors = () => JSON.parse(screen.getByTestId('errors').textContent || '[]') as string[];
const box = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const DEFAULT_WIRE = {
  require_named_table: true,
  require_stock_physics: true,
  require_factory_adjustments: true,
  adjustments_allowed: ['Free Play'],
  require_known_build: true,
  allow_nightly_builds: true,
  blessed_build_hashes: [],
  min_tilt_sensitivity: 300,
  max_accel_gain: 150,
  require_nudge_filter: false,
};

describe('TournamentForm — the midnight box (W123.2)', () => {
  it('is unticked by default and can be ticked and unticked in Open play and in Sanctioned play', () => {
    render(<Harness />);
    const midnight = () => screen.getByRole('checkbox', { name: /Deny Midnight Madness/ }) as HTMLInputElement;
    expect(midnight().checked).toBe(false);
    expect(payload()).toMatchObject({ refuse_midnight: false, integrity_mode: 'open' });
    expect(screen.getByText(/Off: Midnight Madness games count, with a mark/)).toBeInTheDocument();

    fireEvent.click(midnight());
    expect(payload()).toMatchObject({ refuse_midnight: true, integrity_mode: 'open' });
    expect(screen.getByText(/They still use an attempt/)).toBeInTheDocument();

    // Changing the mode leaves it alone, and it is not one of the Sanctioned rules.
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    expect(payload()).toMatchObject({ refuse_midnight: true, integrity_mode: 'sanctioned', sanctioned_rules: DEFAULT_WIRE });
    expect(screen.getByTestId('integrity-rules')).not.toContainElement(midnight());
    fireEvent.click(midnight());
    expect(payload()).toMatchObject({ refuse_midnight: false, integrity_mode: 'sanctioned' });
  });
});

describe('TournamentForm — Integrity section', () => {
  it('defaults to Open play with the rules shown as "Flag on these", at the server defaults (W124)', () => {
    render(<Harness />);
    expect(screen.getByRole('button', { name: 'Open play' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Any table of the game counts/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Flag on these' })).toBeInTheDocument();
    expect(screen.getByText(/still counts, and is marked Flagged/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Require a known build')).toBeNull();
    expect(box('Not a known build').checked).toBe(true);
    expect(box('Nudge filter off').checked).toBe(false);
    expect(payload()).toMatchObject({ integrity_mode: 'open', sanctioned_rules: DEFAULT_WIRE });
  });

  it('switching to Sanctioned play shows the rule fields with the server defaults', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));

    expect(screen.getByText(/held out of this tournament/)).toBeInTheDocument();
    // W146 (owner 2026-12-14): the help says typed scores are refused, not merely uncounted.
    expect(screen.getByText(/A typed score is refused/)).toBeInTheDocument();
    expect(screen.getByTestId('integrity-rules')).toBeInTheDocument();
    expect(box('Require the named table').checked).toBe(true);
    expect(box('Require stock physics').checked).toBe(true);
    expect(box('Require factory adjustments').checked).toBe(true);
    expect(box('Require a known build').checked).toBe(true);
    expect(box('Allow nightly builds').checked).toBe(true);
    expect(box('Require the nudge filter').checked).toBe(false);
    expect(box('Minimum tilt sensitivity').value).toBe('300');
    expect(box('Maximum accelerometer gain').value).toBe('150');
    expect(box('Allowed adjustments').value).toBe('Free Play');
    expect((screen.getByLabelText('Blessed build hashes') as HTMLTextAreaElement).value).toBe('');
    expect(payload()).toMatchObject({ integrity_mode: 'sanctioned', sanctioned_rules: DEFAULT_WIRE });
  });

  it('edited rules reach the payload as the wire shape (lists parsed, hashes lower-cased)', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    fireEvent.click(box('Require the nudge filter'));
    fireEvent.click(box('Allow nightly builds'));
    fireEvent.change(box('Minimum tilt sensitivity'), { target: { value: '450' } });
    fireEvent.change(box('Maximum accelerometer gain'), { target: { value: '200' } });
    fireEvent.change(box('Allowed adjustments'), { target: { value: 'Free Play, Balls Per Game ,,' } });
    const hash = 'A'.repeat(64);
    fireEvent.change(screen.getByLabelText('Blessed build hashes'), { target: { value: `${hash}\n\n` } });

    expect(payload().sanctioned_rules).toEqual({
      ...DEFAULT_WIRE,
      require_nudge_filter: true,
      allow_nightly_builds: false,
      min_tilt_sensitivity: 450,
      max_accel_gain: 200,
      adjustments_allowed: ['Free Play', 'Balls Per Game'],
      blessed_build_hashes: ['a'.repeat(64)],
    });
    expect(errors()).toEqual([]);
  });

  it('Open play: each rule can be switched off, the two number rules included, and the switch is sent (W124)', () => {
    render(<Harness />);
    for (const label of ['Not the named table', 'Physics not stock', 'Adjustments not factory', 'Not a known build', 'Tilt sensitivity below', 'Accelerometer gain above (%)']) {
      fireEvent.click(box(label));
      expect(box(label).checked).toBe(false);
    }
    expect(screen.queryByLabelText('Minimum tilt sensitivity')).toBeNull();
    expect(screen.queryByLabelText('Maximum accelerometer gain')).toBeNull();
    expect(payload()).toMatchObject({ integrity_mode: 'open', sanctioned_rules: {
      require_named_table: false, require_stock_physics: false, require_factory_adjustments: false,
      require_known_build: false, min_tilt_sensitivity: 0, max_accel_gain: 0, require_nudge_filter: false,
    } });
    // Ticked again: back to the server's default.
    fireEvent.click(box('Accelerometer gain above (%)'));
    expect(box('Maximum accelerometer gain').value).toBe('150');
  });

  it('tuned rules survive a switch to Open play and back', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    fireEvent.change(box('Minimum tilt sensitivity'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open play' }));
    expect(payload()).toMatchObject({ integrity_mode: 'open', sanctioned_rules: { min_tilt_sensitivity: 500 } });
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    expect(box('Minimum tilt sensitivity').value).toBe('500');
  });

  it('reports a hash that is not 64 hex characters, in both modes', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByLabelText('Blessed build hashes'), { target: { value: 'not-a-hash' } });
    expect(screen.getByRole('alert').textContent).toMatch(/not a SHA-256/);
    expect(errors()).toHaveLength(1);
    // Open play flags on the same list (W124), so the mistake is reported there too.
    fireEvent.click(screen.getByRole('button', { name: 'Open play' }));
    expect(errors()).toHaveLength(1);
  });

  it('clamps the number rules to their ranges', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Sanctioned play' }));
    fireEvent.change(box('Minimum tilt sensitivity'), { target: { value: '5000' } });
    expect(payload().sanctioned_rules.min_tilt_sensitivity).toBe(1000);
    fireEvent.change(box('Maximum accelerometer gain'), { target: { value: '10' } });
    expect(payload().sanctioned_rules.max_accel_gain).toBe(50);
  });

  it('renders a stored Sanctioned tournament with its own rules', () => {
    render(<Harness initial={{
      integrityMode: 'sanctioned',
      sanctionedRules: { ...defaultSanctionedRules, requireStockPhysics: false, adjustmentsAllowed: 'Free Play, Tilt Warnings' },
    }} />);
    expect(screen.getByRole('button', { name: 'Sanctioned play' })).toHaveAttribute('aria-pressed', 'true');
    expect(box('Require stock physics').checked).toBe(false);
    expect(box('Allowed adjustments').value).toBe('Free Play, Tilt Warnings');
  });

  it('is offered on an event too', () => {
    render(<Harness initial={{ format: 'event' }} />);
    expect(screen.getByRole('button', { name: 'Sanctioned play' })).toBeInTheDocument();
    expect(payload().integrity_mode).toBe('open');
  });
});
