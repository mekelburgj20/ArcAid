import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CardRouter from '../CardRouter';
import type { GameLeaderboard } from '../../ScoreboardComponents';
import type { ScoreboardStyle } from '../../../lib/scoreboardThemes';
import { stubResizeObserver } from '../../../test/stubResizeObserver';

stubResizeObserver();

/**
 * A51.5 — the table the pick chose, "Play: <authors> v<version>" with its
 * download link, on an open card in every card style.
 */
const STYLES: ScoreboardStyle[] = ['showcase', 'banner', 'minimal', 'arcade'];

function makeLb(over: Partial<GameLeaderboard> = {}): GameLeaderboard {
  return {
    gameId: 'g-tmnt',
    gameName: 'TMNT',
    displayName: null,
    tournamentName: 'Daily Grind',
    tournamentType: 'DG',
    tournamentId: 't-1',
    imageUrl: null,
    gameStatus: 'ACTIVE',
    catalogueStyleId: null,
    logoStyleId: null,
    bgStyleId: null,
    styleHeaderDisabled: false,
    notes: null,
    rankings: [],
    playTable: {
      vpsTableId: 'vt-1',
      label: 'JPSalas, Tom Tower v1.2',
      downloadUrl: 'https://www.vpuniverse.com/files/file/123/',
      downloadHost: 'vpuniverse.com',
    },
    ...over,
  };
}

describe.each(STYLES)('%s card — Play line', (style) => {
  const renderCard = (lb: GameLeaderboard) => render(
    <MemoryRouter>
      <CardRouter lb={lb} slug="rtx" style={style} maxScores={10} onSubmitScore={vi.fn()} />
    </MemoryRouter>,
  );

  it('names the chosen table and links its download page', () => {
    renderCard(makeLb());
    const strip = screen.getByTestId('card-play-table');
    expect(strip).toHaveTextContent('Play: JPSalas, Tom Tower v1.2');
    const link = screen.getByRole('link', { name: 'Download JPSalas, Tom Tower v1.2 from vpuniverse.com' });
    expect(link).toHaveAttribute('href', 'https://www.vpuniverse.com/files/file/123/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveTextContent('vpuniverse.com');
  });

  it('shows the line without a link when VPS lists no download', () => {
    renderCard(makeLb({ playTable: { vpsTableId: 'vt-1', label: 'JPSalas v1.2', downloadUrl: null, downloadHost: null } }));
    expect(screen.getByTestId('card-play-table')).toHaveTextContent('Play: JPSalas v1.2');
    expect(screen.queryByRole('link', { name: /^Download/ })).toBeNull();
  });

  it('says nothing when the pick named no table, or the card is finished', () => {
    const { unmount } = renderCard(makeLb({ playTable: null }));
    expect(screen.queryByTestId('card-play-table')).toBeNull();
    unmount();
    renderCard(makeLb({ gameStatus: 'COMPLETED' }));
    expect(screen.queryByTestId('card-play-table')).toBeNull();
  });
});
