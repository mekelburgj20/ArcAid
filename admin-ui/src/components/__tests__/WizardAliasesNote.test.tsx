import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import WizardAliasesNote from '../WizardAliasesNote';

describe('WizardAliasesNote', () => {
  it('lists the edition names after "Also on the Wizard as"', () => {
    render(<WizardAliasesNote names={['Getaway: Baby Driver Edition', 'Getaway PuP']} />);
    const el = screen.getByTestId('wizard-aliases');
    expect(el.textContent).toBe('Also on the Wizard as Getaway: Baby Driver Edition, Getaway PuP');
  });
  it('renders nothing without names', () => {
    const { container } = render(<WizardAliasesNote names={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
