import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import AlsoInNote from '../AlsoInNote';

/** B1 (ADR 0054) - a history row that is one play in several tournaments names the others. */
describe('AlsoInNote', () => {
    it('names every other tournament, whole', () => {
        render(<AlsoInNote names={['Weekly B', 'Monthly Marathon of Very Long Tournament Names']} />);
        expect(screen.getByTestId('also-in-note')).toHaveTextContent('Also in: Weekly B, Monthly Marathon of Very Long Tournament Names');
    });

    it('renders nothing for a play in one tournament', () => {
        const { container } = render(<AlsoInNote names={[]} />);
        expect(container).toBeEmptyDOMElement();
        const none = render(<AlsoInNote />);
        expect(none.container).toBeEmptyDOMElement();
    });
});
