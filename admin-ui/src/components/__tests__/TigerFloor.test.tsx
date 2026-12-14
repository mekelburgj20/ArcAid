import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ThemeProvider } from '../ThemeProvider';
import ThemeFloor from '../ThemeFloor';
import { GameCard, type GameLeaderboard } from '../ScoreboardComponents';
import ScoreboardSurface from '../scoreboard/ScoreboardSurface';
import { stubResizeObserver } from '../../test/stubResizeObserver';
import { backPage } from '../../lib/tigerBacking';
import { TIGER_WIDE_COLUMN, tigerColumnFor } from '../../lib/tigerColumn';
import { tigerStripes } from '../../lib/tigerStripes';
import { THEME_IDS } from '../../lib/themeIds';

/**
 * G38: the Speegle theme's tiger floor. Only that theme ever gets it, the art
 * stays the approved art, and the page's text is backed before any navy shows.
 */

stubResizeObserver();

const BOARD: GameLeaderboard = { gameId: 'g1', gameName: 'Taxi', displayName: null, tournamentName: 'Daily', tournamentType: 'DG', imageUrl: null, gameStatus: 'ACTIVE', catalogueStyleId: null, logoStyleId: null, bgStyleId: null, styleHeaderDisabled: false, notes: null, rankings: [] };

const ROOT = [process.cwd(), resolve(process.cwd(), 'admin-ui')].find(d => existsSync(resolve(d, 'src/index.css')))!;
const css = readFileSync(resolve(ROOT, 'src/index.css'), 'utf8');

/** jsdom has no canvas. This one reads the rgb() and rgba() colours the tests use, laid over each other. */
function stubCanvas(scramble = false) {
  let px = [0, 0, 0, 0];
  const ctx = {
    fillStyle: '',
    clearRect: () => { px = [0, 0, 0, 0]; },
    fillRect() {
      const n = (/rgba?\(([^)]*)\)/.exec(ctx.fillStyle)?.[1] ?? '0,0,0,0').split(',').map(Number);
      const a = n[3] ?? 1;
      px = [0, 1, 2].map(i => Math.round(n[i] * a + px[i] * (1 - a))).concat(Math.max(px[3], a * 255));
    },
    getImageData: () => ({ data: scramble ? [9, 99, 199, 77] : px }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as RenderingContext);
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.style.setProperty('--color-deep', 'rgb(255, 213, 0)');
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.resolve(String(url).startsWith('/api/portal') ? { id: 'r', roomId: 'r', slug: 'rooma', name: 'r', ui_theme: null, public_theme: null } : {}),
  })));
});

afterEach(() => {
  document.documentElement.removeAttribute('style');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderFloor = () => render(
  <MemoryRouter initialEntries={['/rooma']}>
    <ThemeProvider>
      <Routes><Route path="/:slug" element={<div><ThemeFloor /><p>page text</p></div>} /></Routes>
    </ThemeProvider>
  </MemoryRouter>,
);
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 30)); });

describe('which theme gets it', () => {
  it('draws the stripes, never the carpet, on Speegle', async () => {
    stubCanvas();
    localStorage.setItem('arcaid-theme-personal', 'speegle');
    renderFloor();
    const floor = await screen.findByTestId('tiger-floor');
    expect(floor).toHaveAttribute('aria-hidden', 'true');
    await waitFor(() => expect(floor.querySelector('.tiger-floor__navy')).not.toBeNull());
    expect(screen.getByText('page text')).toHaveAttribute('data-tiger-text');
    expect(screen.queryByTestId('carpet-floor')).toBeNull();
  });

  it('draws nothing, and marks nothing, with the floor off', async () => {
    stubCanvas();
    localStorage.setItem('arcaid-theme-personal', 'speegle');
    localStorage.setItem('arcaid-floor', 'off');
    renderFloor();
    await settle();
    expect(screen.queryByTestId('tiger-floor')).toBeNull();
    expect(screen.getByText('page text')).not.toHaveAttribute('data-tiger-text');
  });

  it.each(THEME_IDS.filter(id => id !== 'speegle'))('never touches %s', async theme => {
    stubCanvas();
    localStorage.setItem('arcaid-theme-personal', theme);
    renderFloor();
    await settle();
    expect(screen.queryByTestId('tiger-floor')).toBeNull();
    expect(document.querySelector('[data-tiger-text], [data-tiger-fill], [data-tiger-icon]')).toBeNull();
  });

  it('has no rule that can match without a tiger floor on the page', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...rules.matchAll(/([^{}]+)\{/g)].map(m => m[1].trim()).filter(s => /tiger/.test(s) && !s.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(8);
    for (const list of selectors) {
      // Each selector of a list, not the commas inside :is() and :where().
      for (const one of list.split(/,(?![^(]*\))/)) expect(one.trim(), list).toMatch(/^(:where\(|\.theme-speegle )?\.tiger-floor/);
    }
    // The stripes' colours exist on Speegle's own floor and nowhere else.
    const own = /\.theme-speegle \.tiger-floor \{([^}]*)\}/.exec(rules)![1];
    expect([...rules.matchAll(/--tiger-(navy|amber)\s*:/g)]).toHaveLength(2);
    expect([...own.matchAll(/--tiger-(navy|amber)\s*:/g)]).toHaveLength(2);
  });
});

describe('the navy waits for the text', () => {
  it('leaves it out when the browser cannot be trusted to read colours', async () => {
    stubCanvas(true);
    localStorage.setItem('arcaid-theme-personal', 'speegle');
    renderFloor();
    const floor = await screen.findByTestId('tiger-floor');
    await settle();
    expect(floor.querySelector('.tiger-floor__amber')).not.toBeNull();
    expect(floor.querySelector('.tiger-floor__navy')).toBeNull();
    expect(screen.getByText('page text')).not.toHaveAttribute('data-tiger-text');
  });
});

describe('backPage', () => {
  const page = (html: string) => {
    document.body.innerHTML = `<div id="layout" style="color: rgb(0, 40, 110)"><div id="floor"></div><main>${html}</main></div>`;
    return document.getElementById('floor')!;
  };
  const mark = (id: string) => document.getElementById(id)!.getAttribute('data-tiger-text');
  afterEach(() => { document.body.innerHTML = ''; });

  it('backs bare text and icons, and leaves anything on a solid surface or a card alone', () => {
    stubCanvas();
    backPage(page(`
      <p id="bare">Text</p><svg id="icon"></svg>
      <div style="background-color: rgb(255, 246, 196)"><p id="solid">Text</p></div>
      <div class="scoreboard-card-slot"><p id="card">Text</p></div>
      <div class="scoreboard-card-slot" data-on-page><div class="scoreboard-card-slot" data-on-page><p id="list">Text</p></div></div>
      <p id="white" style="color: rgb(255, 255, 255)">Text</p>
      <h2 id="big" style="font-size: 20px">Text</h2>`));
    expect(mark('bare')).toBe('ends');
    expect(mark('list')).toBe('ends');
    expect(document.getElementById('icon')).toHaveAttribute('data-tiger-icon');
    expect([mark('solid'), mark('card'), mark('white')]).toEqual([null, null, null]);
    expect(mark('big')).toBe('ring');
  });

  it.each(['scroll', 'grid', 'vertical'])('backs the compact ranking list, which has no card, in the %s layout', layout => {
    stubCanvas();
    const { container } = render(
      <MemoryRouter>
        <div id="layout" style={{ color: 'rgb(0, 40, 110)' }}>
          <div id="floor" />
          <ScoreboardSurface
            config={{ SCOREBOARD_STYLE: 'banner', SCOREBOARD_LAYOUT: layout, SCOREBOARD_RANKINGS_STYLE: 'compact' }}
            roomName="Room" slug="rooma" leaderboards={[BOARD]}
            rankingGroups={[{ group: { id: 'g', name: 'Season', description: '', rank_method: 'max_10', best_n: 0, min_games: 0 }, rankings: [{ rank: 1, iscored_username: 'Wyo', total_points: 5, games_played: 1 }] }]}
          />
        </div>
      </MemoryRouter>,
    );
    const stop = backPage(container.querySelector('#floor')!)!;
    expect(screen.getByText('1')).toHaveAttribute('data-tiger-text'); // the rank, in the page's own ink
    stop();
  });

  it('gives a see-through classic card the page colour, and leaves a solid or picture-filled one', () => {
    const root = (cardOpacity?: number, bgFill = 'off') => render(
      <MemoryRouter><GameCard lb={BOARD} cardOpacity={cardOpacity} bgFill={bgFill} /></MemoryRouter>,
    ).container.querySelector('.border-2')!;
    expect(root(0.4)).toHaveAttribute('data-see-through');
    for (const card of [root(), root(1), root(0.4, 'fill')]) expect(card).not.toHaveAttribute('data-see-through');
    expect(css).toContain('.tiger-floor ~ * [data-see-through] { background-color: var(--tiger-page); }');
  });

  it('only reaches past the ends of text that stands alone (it would cut its neighbour)', () => {
    stubCanvas();
    backPage(page('<p id="p">Wait <span id="in" style="display: inline">60 days</span> between plays</p>'));
    expect([mark('p'), mark('in')]).toEqual(['band', 'band']);
  });

  it('makes a see-through box solid, in the colour it shows over the page, and leaves what is in it alone', () => {
    stubCanvas();
    backPage(page('<div id="box" style="background-color: rgba(0, 0, 0, 0.1)"><p id="in">Text</p></div>'));
    const box = document.getElementById('box')!;
    expect(box).toHaveAttribute('data-tiger-fill');
    expect(box.style.getPropertyValue('--tiger-fill')).toBe('rgb(230, 192, 0)');
    expect(mark('in')).toBeNull();
  });

  it('backs text that arrives later or is shown later, and takes every mark off when it stops', async () => {
    stubCanvas();
    const stop = backPage(page('<section id="s"><p id="hidden" style="display: none">Later</p><i style="background-color: rgba(0, 0, 0, 0.1)">x</i></section>'))!;
    expect(mark('hidden')).toBeNull();
    document.getElementById('s')!.insertAdjacentHTML('beforeend', '<p id="new">New</p>');
    document.getElementById('hidden')!.style.display = 'block';
    await Promise.resolve();
    expect([mark('new'), mark('hidden')]).toEqual(['ends', 'ends']);
    stop();
    expect(document.body.innerHTML).not.toContain('tiger');
  });

  it('never adds, moves or wraps a node: React owns them', () => {
    stubCanvas();
    const floor = page('<p>One <b>two</b> three</p><button style="border: 1px solid">Press</button>');
    const before = [...document.querySelectorAll('#layout *')];
    const texts = document.getElementById('layout')!.textContent;
    const stop = backPage(floor)!;
    expect([...document.querySelectorAll('#layout *')]).toEqual(before);
    expect(document.getElementById('layout')!.textContent).toBe(texts);
    stop();
  });
});

describe('tigerStripes', () => {
  const stripes = (d: string) => d.split('Z').filter(Boolean);

  it('is the same coat every time, and a taller screen only adds to it', () => {
    for (const [w, column] of [[390, TIGER_WIDE_COLUMN], [1600, 'cards'], [1600, 768], [1600, TIGER_WIDE_COLUMN]] as const) {
      const short = tigerStripes(w, 800, column);
      expect(tigerStripes(w, 800, column)).toEqual(short);
      const tall = new Set([...stripes(tigerStripes(w, 1200, column).navy), ...stripes(tigerStripes(w, 1200, column).amber)]);
      // The last few, at the bottom edge of the right side, may give way to a new stripe facing them.
      const kept = [...stripes(short.navy), ...stripes(short.amber)].filter(s => tall.has(s)).length;
      expect(kept / (stripes(short.navy).length + stripes(short.amber).length)).toBeGreaterThan(0.95);
    }
  });

  it("reaches well into a phone's page, at lengths that vary", () => {
    const reach = stripes(tigerStripes(390, 844, TIGER_WIDE_COLUMN).navy).map(d => {
      const xs = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)(?=[CZ]|$)/g)].map(m => Number(m[1]));
      return xs[0] < 195 ? Math.max(...xs) : 390 - Math.min(...xs);
    });
    expect(Math.max(...reach)).toBeGreaterThan(390 * 0.55);
    expect(Math.min(...reach)).toBeLessThan(390 * 0.2);
    expect(new Set(reach.map(Math.round)).size).toBeGreaterThan(15);
  });

  it('knows the pages with room at the sides', () => {
    expect(tigerColumnFor('/rtx_pinball')).toBe('cards');
    expect(tigerColumnFor('/rtx_pinball/')).toBe('cards');
    expect(tigerColumnFor('/rtx_pinball/lobby')).toBe(768);
    expect(tigerColumnFor('/rtx_pinball/members')).toBe(1024);
    expect(tigerColumnFor('/rtx_pinball/games/Lobby')).toBe(TIGER_WIDE_COLUMN);
  });
});
