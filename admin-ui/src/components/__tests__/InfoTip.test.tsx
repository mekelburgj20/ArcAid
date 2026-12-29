import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { InfoTip } from '../Tooltip';

describe('InfoTip', () => {
  it('opens by keyboard focus, is described by its text, and closes on blur', () => {
    render(<InfoTip text="What it does" />);
    expect(screen.queryByRole('tooltip')).toBeNull();
    const mark = screen.getByRole('button', { name: 'Help' });
    expect(mark).toHaveAttribute('tabindex', '0');
    act(() => mark.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('What it does');
    expect(mark).toHaveAccessibleDescription('What it does');
    act(() => mark.blur());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a press opens the help and never flips the checkbox whose label it sits in', () => {
    const flipped = vi.fn();
    render(<label><input type="checkbox" onChange={flipped} /> Auto-pick <InfoTip text="Picks for you" /></label>);
    fireEvent.click(screen.getByRole('button', { name: 'Help' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Picks for you');
    expect(flipped).not.toHaveBeenCalled();
    // The label still works, and names the checkbox.
    fireEvent.click(screen.getByText(/Auto-pick/));
    expect(flipped).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('Escape closes the help first, not the pop-up around it', () => {
    const outer = vi.fn();
    render(<div onKeyDown={e => { if (e.key === 'Escape') outer(); }}><InfoTip text="x" /></div>);
    const mark = screen.getByRole('button', { name: 'Help' });
    fireEvent.focus(mark);
    fireEvent.keyDown(mark, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(mark, { key: 'Escape' });
    expect(outer).toHaveBeenCalledTimes(1);
  });
});
