import { afterEach, describe, it, expect, vi } from 'vitest';
import { useRef } from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CardRouter from '../CardRouter';
import { GameCard, type GameLeaderboard } from '../../ScoreboardComponents';
import { CARD_TITLE, cardTitleMinHeight, useLevelCardTitles } from '../../../hooks/useLevelCardTitles';
import { stubResizeObserver } from '../../../test/stubResizeObserver';

stubResizeObserver();

/**
 * B47 - a game title wraps to as many lines as it needs, on every card style
 * (house rule: never cut short), and the cards of one row still line up.
 */

const LONG = 'Indiana Jones and the Temple of Doom: The Pinball Adventure (Premium Anniversary Edition)';

const lb: GameLeaderboard = {
  gameId: 'game-1',
  gameName: LONG,
  displayName: null,
  tournamentName: 'Daily Grind',
  tournamentType: 'DG',
  imageUrl: null,
  gameStatus: 'ACTIVE',
  catalogueStyleId: null,
  logoStyleId: null,
  bgStyleId: null,
  styleHeaderDisabled: false,
  notes: null,
  rankings: [],
};

/** Every box from the title's text up to the page: none may cut it short. */
function expectNotCut(title: HTMLElement) {
  for (let el: HTMLElement | null = title; el; el = el.parentElement) {
    const style = el.getAttribute('style') ?? '';
    expect(style).not.toMatch(/line-clamp/i);
    expect(style).not.toMatch(/text-overflow/i);
    expect(el.className).not.toMatch(/\btruncate\b|line-clamp/);
    // Hiding what does not fit is only fine on a box that may grow.
    if (/\boverflow-hidden\b/.test(el.className)) expect(el.className).not.toMatch(/(^|\s)(max-)?h-\[/);
  }
}

describe('card titles wrap in full', () => {
  it.each(['banner', 'minimal', 'showcase', 'arcade'])('%s card', style => {
    render(
      <MemoryRouter>
        <CardRouter style={style} lb={lb} slug="room" maxScores={5} onSubmitScore={() => {}} />
      </MemoryRouter>,
    );
    for (const title of screen.getAllByText(LONG)) expectNotCut(title);
  });

  it.each(['banner', 'compact', 'sidebar', 'wheel'])('older card, %s header', headerStyle => {
    render(
      <MemoryRouter>
        <GameCard lb={lb} slug="room" maxScores={5} onSubmitScore={() => {}} headerStyle={headerStyle} />
      </MemoryRouter>,
    );
    for (const title of screen.getAllByText(LONG)) expectNotCut(title);
  });
});

describe('useLevelCardTitles', () => {
  afterEach(() => vi.restoreAllMocks());

  function Board({ titles }: { titles: Array<{ name: string; top: number; height: number }> }) {
    const ref = useRef<HTMLDivElement>(null);
    useLevelCardTitles(ref);
    return (
      <div ref={ref}>
        {titles.map(t => (
          <h3 key={t.name} {...CARD_TITLE} data-top={t.top} data-height={t.height}>{t.name}</h3>
        ))}
      </div>
    );
  }

  const room = (name: string) => screen.getByText(name).style.getPropertyValue('--card-title-h');

  it('gives the titles of one row the height of the tallest, and leaves other rows alone', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.height ?? 0);
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: Number(this.dataset.top ?? 0) } as DOMRect;
    });

    const titles = [
      { name: 'Taxi', top: 100, height: 35 },
      { name: 'Long', top: 100, height: 88 },
      { name: 'Next row', top: 500, height: 35 },
    ];
    const { rerender } = render(<Board titles={titles} />);
    expect(room('Taxi')).toBe('88px');
    expect(room('Long')).toBe('');
    expect(room('Next row')).toBe('');

    // The long one leaves the board: its neighbour goes back to its own height.
    rerender(<Board titles={titles.filter(t => t.name !== 'Long')} />);
    expect(room('Taxi')).toBe('');
  });

  it('keeps the two reserved lines as the floor', () => {
    expect(cardTitleMinHeight(35)).toBe('max(35px, var(--card-title-h, 0px))');
  });
});
