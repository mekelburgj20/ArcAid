import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import RowToggle from '../RowToggle';
import CardNoScores from '../CardNoScores';
import BannerCard from '../BannerCard';
import type { GameLeaderboard } from '../../ScoreboardComponents';

/**
 * G22 — the +, - and chevron at a score row's end are buttons (keyboard
 * reachable, a 44 px tap area on touch), and a card with no scores says what
 * goes there and what to do.
 */

describe('RowToggle', () => {
  it('+ shows the history, without the row also getting the press', () => {
    const onToggle = vi.fn();
    const onRow = vi.fn();
    render(<div onClick={onRow}><RowToggle canExpand isExpanded={false} showHint={false} onToggle={onToggle} size={10} /></div>);
    const plus = screen.getByRole('button', { name: 'Show score history' });
    expect(plus).toHaveClass('sb-hit', 'sb-hit--end');
    fireEvent.click(plus);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onRow).not.toHaveBeenCalled();
  });

  it('- hides the history', () => {
    const onToggle = vi.fn();
    render(<RowToggle canExpand isExpanded showHint onToggle={onToggle} onOpen={vi.fn()} size={10} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide score history' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('the chevron opens the game details', () => {
    const onOpen = vi.fn();
    render(<RowToggle canExpand={false} isExpanded={false} showHint onToggle={vi.fn()} onOpen={onOpen} size={10} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open game details' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('draws nothing when the row does nothing', () => {
    const { container } = render(<RowToggle canExpand={false} isExpanded={false} showHint={false} onToggle={vi.fn()} size={10} />);
    expect(container).toBeEmptyDOMElement();
  });
});

const LB = {
  gameId: 'g1', gameName: 'Twilight Zone', displayName: null, tournamentName: 'Daily Grind', tournamentType: 'DG',
  imageUrl: null, gameStatus: 'ACTIVE', catalogueStyleId: null, logoStyleId: null, bgStyleId: null,
  styleHeaderDisabled: false, rankings: [], tournamentId: 't1',
} as unknown as GameLeaderboard;

describe('CardNoScores', () => {
  it('says what goes here, and Post a score opens the score sheet for this card', () => {
    const onSubmit = vi.fn();
    render(<CardNoScores lb={LB} onSubmitScore={onSubmit} />);
    expect(screen.getByText('No scores yet')).toBeInTheDocument();
    expect(screen.getByText(/post your score to take first place/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Post a score' }));
    expect(onSubmit).toHaveBeenCalledWith(LB);
  });

  it('offers no button where the card has no score sheet (kiosk, previews)', () => {
    render(<CardNoScores lb={LB} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a finished table with no scores just says so', () => {
    render(<CardNoScores lb={{ ...LB, gameStatus: 'COMPLETED' }} onSubmitScore={vi.fn()} />);
    expect(screen.getByText('No scores were posted')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a Banner card with no scores shows it', () => {
    render(<MemoryRouter><BannerCard lb={LB} slug="rtx" maxScores={5} onSubmitScore={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Post a score' })).toBeInTheDocument();
  });
});
