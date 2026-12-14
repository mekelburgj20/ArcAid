import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import StarRating from '../StarRating';

/** The star control, by keyboard and by name (C23 follow-up). */
describe('StarRating', () => {
  it('every star can take the keyboard focus, and is a real button', () => {
    const onRate = vi.fn();
    render(<StarRating rating={2} onRate={onRate} />);
    const stars = screen.getAllByRole('button');
    expect(stars.map(s => s.getAttribute('aria-label'))).toEqual(
      ['Rate 1 star', 'Rate 2 stars', 'Rate 3 stars', 'Rate 4 stars', 'Rate 5 stars']);
    for (const star of stars) {
      star.focus();
      expect(star).toHaveFocus();
      // A native button: the browser presses it on Enter and Space.
      expect(star.tagName).toBe('BUTTON');
      // The house focus ring (index.css) must not be switched off.
      expect(star.className).not.toContain('outline-none');
    }
    fireEvent.click(stars[2]);
    expect(onRate).toHaveBeenCalledWith(3);
  });

  it('never submits a form it sits in', () => {
    const onSubmit = vi.fn(e => e.preventDefault());
    render(<form onSubmit={onSubmit}><StarRating rating={0} onRate={() => {}} /></form>);
    fireEvent.click(screen.getByRole('button', { name: 'Rate 5 stars' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('says how many stars it shows', () => {
    const { rerender } = render(<StarRating rating={2} onRate={() => {}} />);
    expect(screen.getByRole('group', { name: 'Star rating, 2 of 5' })).toBeInTheDocument();
    rerender(<StarRating rating={4} />);
    expect(screen.getByRole('img', { name: 'Star rating, 4 of 5' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<StarRating rating={0} />);
    expect(screen.getByRole('img', { name: 'Star rating, none yet' })).toBeInTheDocument();
  });
});
