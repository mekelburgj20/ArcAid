import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CardRouter from '../CardRouter';
import { eventPageLink } from '../eventLink';
import { GameCard, type GameLeaderboard } from '../../ScoreboardComponents';
import type { ScoreboardStyle } from '../../../lib/scoreboardThemes';
import { stubResizeObserver } from '../../../test/stubResizeObserver';

stubResizeObserver();

/**
 * B35 — an ACTIVE event round's card links to the event's own page, in every
 * card style, so closing the LIVE banner no longer removes the only door.
 */
const STYLES: ScoreboardStyle[] = ['showcase', 'banner', 'minimal', 'arcade'];

/** An event round: the server sends `witnessFlagMode` on these cards only. */
function makeLb(over: Partial<GameLeaderboard> = {}): GameLeaderboard {
  return {
    gameId: 'g-congo',
    gameName: 'Congo',
    displayName: null,
    tournamentName: 'Last Call',
    tournamentType: 'LC',
    tournamentId: 't-event',
    imageUrl: null,
    gameStatus: 'ACTIVE',
    catalogueStyleId: null,
    logoStyleId: null,
    bgStyleId: null,
    styleHeaderDisabled: false,
    notes: null,
    rankings: [],
    witnessFlagMode: 'prevent',
    ...over,
  };
}

describe('eventPageLink', () => {
  const link = eventPageLink('rtx');

  it.each(['prevent', 'flag'] as const)('links a live event round (%s)', (witnessFlagMode) => {
    expect(link(makeLb({ witnessFlagMode }))).toBe('/rtx/events/t-event');
  });

  it('never links a rotation card, a finished round, a pinned board or a page with no room', () => {
    expect(link(makeLb({ witnessFlagMode: undefined }))).toBeUndefined();
    expect(link(makeLb({ gameStatus: 'COMPLETED' }))).toBeUndefined();
    expect(link(makeLb({ tournamentId: null }))).toBeUndefined();
    expect(eventPageLink('')(makeLb())).toBeUndefined();
  });
});

describe.each(STYLES)('%s card — Live event link', (style) => {
  const renderCard = (lb: GameLeaderboard, withLink = true) => render(
    <MemoryRouter>
      <CardRouter
        lb={lb} slug="rtx" style={style} maxScores={10} onSubmitScore={vi.fn()}
        eventLinkTo={withLink ? eventPageLink('rtx')(lb) : undefined}
      />
    </MemoryRouter>,
  );

  it('sits beside Full Leaderboard and names the event', () => {
    renderCard(makeLb());
    const link = screen.getByRole('link', { name: 'Live event: Last Call' });
    expect(link).toHaveAttribute('href', '/rtx/events/t-event');
    expect(link).toHaveTextContent('Live event');
    expect(screen.getByRole('link', { name: /Full Leaderboard/ })).toHaveAttribute('href', '/rtx/games/Congo');
  });

  it('a rotation card and the kiosk (no link target) show only Full Leaderboard', () => {
    const { unmount } = renderCard(makeLb({ witnessFlagMode: undefined }));
    expect(screen.queryByTestId('card-event-link')).toBeNull();
    expect(screen.getByRole('link', { name: /Full Leaderboard/ })).toBeInTheDocument();
    unmount();
    renderCard(makeLb(), false);
    expect(screen.queryByTestId('card-event-link')).toBeNull();
  });
});

describe('legacy GameCard — Live event link', () => {
  it('links a live event round', () => {
    const lb = makeLb();
    render(
      <MemoryRouter>
        <GameCard lb={lb} slug="rtx" maxScores={10} eventLinkTo={eventPageLink('rtx')(lb)} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Live event: Last Call' })).toHaveAttribute('href', '/rtx/events/t-event');
  });
});

describe('banner card footer', () => {
  it('is lifted above the art and its dark layer, which hid both links (jsdom cannot hit-test)', () => {
    const lb = makeLb();
    render(
      <MemoryRouter>
        <CardRouter lb={lb} slug="rtx" style="banner" maxScores={10} cardBgFill eventLinkTo={eventPageLink('rtx')(lb)} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('card-event-link').parentElement!.parentElement).toHaveClass('relative', 'z-[1]');
  });
});
