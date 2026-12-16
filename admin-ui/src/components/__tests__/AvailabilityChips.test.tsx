import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import AvailabilityChips from '../AvailabilityChips';

describe('AvailabilityChips', () => {
  it('shows a chip per fact derived from features, with cabinet variants in the hover text', () => {
    render(<AvailabilityChips features={['vpxs_manual', 'atgames', 'atgames_4k', 'wizard_auto']} />);
    expect(screen.getByText('VPX Standalone')).toBeTruthy();
    expect(screen.getByText('AtGames').getAttribute('title')).toContain('4K');
    expect(screen.queryByText('VR')).toBeNull();
    expect(screen.queryByText('BAM')).toBeNull();
  });
  it('shows the facts the server derived', () => {
    render(<AvailabilityChips facts={['vr', 'bam']} />);
    expect(screen.getByText('VR')).toBeTruthy();
    expect(screen.getByText('BAM')).toBeTruthy();
  });
  it('renders nothing for a row with no facts', () => {
    const { container } = render(<AvailabilityChips features={['has_backglass']} />);
    expect(container.firstChild).toBeNull();
  });
});
