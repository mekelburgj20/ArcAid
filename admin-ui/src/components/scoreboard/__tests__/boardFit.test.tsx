import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QRCode from 'qrcode';
import ScoreboardSurface from '../ScoreboardSurface';
import ShowcaseCard from '../ShowcaseCard';
import { GameQRCode, RankingGroupCard, RankingsRow, type GameLeaderboard, type RankingGroupData } from '../../ScoreboardComponents';
import { SHOWCASE_THEMES, DEFAULT_SHOWCASE_THEME } from '../../../lib/scoreboardThemes';
import { stubResizeObserver } from '../../../test/stubResizeObserver';

stubResizeObserver();

const LB: GameLeaderboard = {
  gameId: 'g1', gameName: 'Taxi', displayName: null, tournamentName: 'Daily', tournamentType: 'DG', imageUrl: null,
  gameStatus: 'ACTIVE', catalogueStyleId: null, logoStyleId: null, bgStyleId: null, styleHeaderDisabled: false, notes: null, rankings: [],
};
const GROUP: RankingGroupData = {
  group: { id: 'rg', name: 'Season', description: '', rank_method: 'max_10', best_n: 10, min_games: 1 },
  rankings: [{ rank: 1, iscored_username: 'Wyo', total_points: 980, games_played: 9 }],
};

describe('GameQRCode', () => {
  it('draws the code black on a white plate with 4 clear modules on every side', () => {
    const { getByTestId } = render(<GameQRCode slug="rooma" gameId="g1" size={100} />);
    const svg = getByTestId('game-qr');
    const n = QRCode.create(`${window.location.origin}/rooma/submit/g1`, { errorCorrectionLevel: 'M' }).modules.size;
    expect(svg.getAttribute('viewBox')).toBe(`-4 -4 ${n + 8} ${n + 8}`);
    expect(svg).toHaveClass('bg-white', 'text-black');
    expect(svg).toHaveAttribute('width', '122');
  });
});

describe('a ranking card beside cards with a QR code on top', () => {
  it.each([
    ['match', 'banner'], ['match', 'arcade'], ['compact', 'banner'], ['sidebar', 'banner'], ['plaque', 'banner'],
    ['compact', 'showcase'], ['sidebar', 'showcase'],
  ] as const)('keeps the gap inside its own full height (%s, %s)', (rankingsStyle, scoreboardStyle) => {
    const { container } = render(
      <MemoryRouter><RankingGroupCard {...GROUP} slug="rooma" rankingsStyle={rankingsStyle} scoreboardStyle={scoreboardStyle} qrTopPad={170} /></MemoryRouter>,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.height).toBe('100%');
    expect(root.style.marginTop).toBe('');
    expect(root.style.paddingTop).toBe(scoreboardStyle === 'showcase' ? '212px' : '170px');
  });

  it('has no gap in the vertical layout, where no card is beside it', () => {
    const pad = (SCOREBOARD_LAYOUT: string) => {
      const { container, unmount } = render(
        <MemoryRouter>
          <ScoreboardSurface roomName="Room" slug="rooma" leaderboards={[LB]} rankingGroups={[GROUP]}
            config={{ SCOREBOARD_STYLE: 'banner', SCOREBOARD_QR_MODE: 'all', SCOREBOARD_RANKINGS_STYLE: 'compact', SCOREBOARD_LAYOUT }} />
        </MemoryRouter>,
      );
      const top = (container.querySelector('[data-on-page] > div') as HTMLElement).style.paddingTop;
      unmount();
      return top;
    };
    expect(pad('scroll')).toBe('170px');
    expect(pad('vertical')).toBe('0px');
  });
});

describe('ShowcaseCard', () => {
  it('makes its own room for a top QR code instead of covering its title', () => {
    const card = (qrMode: string) => render(
      <MemoryRouter><ShowcaseCard lb={LB} slug="rooma" theme={SHOWCASE_THEMES[DEFAULT_SHOWCASE_THEME]!} qrMode={qrMode} qrPosition="top-center" qrSize={100} qrOffsetPx={-10} /></MemoryRouter>,
    ).container;
    const on = card('all');
    expect((on.firstElementChild as HTMLElement).style.paddingTop).toBe('154px'); // 42 + 122 - 10
    expect((on.querySelector('[data-testid="game-qr"]')!.parentElement as HTMLElement).style.top).toBe('0px');
    expect((card('disabled').firstElementChild as HTMLElement).style.paddingTop).toBe('42px');
  });
});

describe('the rankings row on a phone', () => {
  it('never draws a card wider than the screen, and stacks them', () => {
    const { container } = render(<MemoryRouter><RankingsRow rankingGroups={[GROUP]} scoreboardStyle="minimal" slug="rooma" /></MemoryRouter>);
    const item = container.querySelector('.scoreboard-rankings-row > div') as HTMLElement;
    expect(item.style.maxWidth).toBe('100%');
    const root = [process.cwd(), resolve(process.cwd(), 'admin-ui')].find(d => d.endsWith('admin-ui'))!;
    const surface = readFileSync(resolve(root, 'src/components/scoreboard/ScoreboardSurface.tsx'), 'utf8');
    const phone = surface.slice(surface.indexOf('@media (max-width: 640px)'));
    expect(phone).toContain('.scoreboard-mobile-vertical .scoreboard-rankings-row { flex-direction: column; }');
  });
});
