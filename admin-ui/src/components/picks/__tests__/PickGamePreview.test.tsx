import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PickGameCard, PickGameRow } from '../PickGameRow';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS, useHoverPreview } from '../useHoverPreview';
import type { GameInfoView, VpsTable } from '../gameInfo';
import type { GameAvailabilityEntry } from '../types';

/**
 * A51.4: the hover card opens only from a game's picture or its name (never
 * the rest of the row), after 150 ms, switches at once to another game's,
 * stays open while the mouse is on it, closes 300 ms after the mouse leaves,
 * opens at once on keyboard focus, closes on Escape, and a click anywhere on
 * it opens the game pop-up. On a phone card a tap on the picture opens the
 * preview inside the card.
 */

const game = (name: string, id: string, extra: Partial<GameAvailabilityEntry> = {}): GameAvailabilityEntry => ({
  name, available: true, daysUntilAvailable: 0, lastPlayedDate: null, lastEndDate: null, lastStatus: null,
  winnerName: null, winnerScore: null, allTimeHigh: 2118460, allTimeHighPlayer: 'PinballWiz',
  manufacturer: 'Williams', year: 1984, global_game_id: id, image_url: `/img/${id}.png`, owner_count: 2,
  avg_rating: 4.1, rating_count: 4, ...extra,
});

const SHUTTLE = game('Space Shuttle', 'gg-ss');
const POOL = game('Pool Sharks', 'gg-ps', { manufacturer: 'Bally', year: 1990, available: false, daysUntilAvailable: 4 });

const table = (id: string, version: string, authors: string[]): VpsTable => ({
  vpsTableId: id, name: null, authors, version, tableFormat: 'VPX', features: [], updatedAt: '2026-10-29T00:00:00.000Z',
  imageUrl: null, note: null, downloadUrls: [], downloadHost: null,
});

const INFO: GameInfoView = {
  meta: { manufacturer: 'Williams', year: 1984, platforms: ['vpx'], subtype: 'SS', players: 4, designers: ['Barry Oursler'], themes: ['Outer Space'], features: [], wheelImage: true },
  tables: [table('t5a', '2.0', ['Bord', 'Rothbauerw']), table('t5b', '1.2', ['UnclePaulie', 'Bord', 'Rothbauerw', 'Sixtoe'])],
  hasRom: true,
  tablesFailed: false,
};

function Harness({ onOpen, ensure }: { onOpen: (g: GameAvailabilityEntry) => void; ensure: (id: string | null | undefined) => void }) {
  const hover = useHoverPreview();
  const row = (g: GameAvailabilityEntry) => (
    <PickGameRow
      key={g.global_game_id}
      game={g}
      slug="room"
      owned={false}
      canPick
      turn={false}
      onPick={() => {}}
      onOpen={(x) => { hover.close(); onOpen(x); }}
      info={INFO}
      ensure={ensure}
      hover={hover}
      hoverKey={g.global_game_id!}
    />
  );
  return <MemoryRouter>{row(SHUTTLE)}{row(POOL)}</MemoryRouter>;
}

function setup() {
  const onOpen = vi.fn();
  const ensure = vi.fn();
  render(<Harness onOpen={onOpen} ensure={ensure} />);
  return { onOpen, ensure };
}

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const card = () => screen.queryByTestId('picks-hover-card');
const nameLink = (name: string) => screen.getByRole('link', { name });
const picture = (name: RegExp) => screen.getByRole('button', { name });

describe('Picks hover card (A51.4)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('opens from the name after 150 ms, and not before', () => {
    setup();
    fireEvent.mouseEnter(nameLink('Space Shuttle'));
    advance(HOVER_OPEN_MS - 10);
    expect(card()).toBeNull();
    advance(10);
    expect(card()).toHaveAccessibleName('Preview of Space Shuttle');
  });

  it('opens from the picture too', () => {
    setup();
    fireEvent.mouseEnter(picture(/^More about Space Shuttle/));
    advance(HOVER_OPEN_MS);
    expect(card()).not.toBeNull();
  });

  it('opens from nothing else in the row', () => {
    setup();
    const row = nameLink('Space Shuttle').closest('.pk-row')!;
    fireEvent.mouseEnter(row);
    fireEvent.mouseEnter(screen.getAllByText('Available')[0]!);
    fireEvent.mouseEnter(screen.getAllByText('Last played')[0]!);
    fireEvent.mouseEnter(screen.getAllByRole('button', { name: 'Pick Space Shuttle' })[0]!);
    advance(1000);
    expect(card()).toBeNull();
  });

  it('a mouse that only sweeps past opens nothing', () => {
    setup();
    fireEvent.mouseEnter(nameLink('Space Shuttle'));
    advance(80);
    fireEvent.mouseLeave(nameLink('Space Shuttle'));
    advance(1000);
    expect(card()).toBeNull();
  });

  it('closes 300 ms after the mouse leaves, but stays while the mouse is on the card', () => {
    setup();
    fireEvent.mouseEnter(nameLink('Space Shuttle'));
    advance(HOVER_OPEN_MS);
    fireEvent.mouseLeave(nameLink('Space Shuttle'));
    advance(HOVER_CLOSE_MS - 50);
    expect(card()).not.toBeNull();
    // The mouse crosses the gap onto the card in time.
    fireEvent.mouseEnter(card()!.parentElement!);
    advance(2000);
    expect(card()).not.toBeNull();
    fireEvent.mouseLeave(card()!.parentElement!);
    advance(HOVER_CLOSE_MS - 1);
    expect(card()).not.toBeNull();
    advance(1);
    expect(card()).toBeNull();
  });

  it('switches at once to another game while one is open', () => {
    setup();
    fireEvent.mouseEnter(nameLink('Space Shuttle'));
    advance(HOVER_OPEN_MS);
    fireEvent.mouseLeave(nameLink('Space Shuttle'));
    fireEvent.mouseEnter(nameLink('Pool Sharks'));
    expect(card()).toHaveAccessibleName('Preview of Pool Sharks');
  });

  /** jsdom draws no keyboard focus ring: say that this focus came from the keyboard. */
  function keyboardFocusRing() {
    const real = Element.prototype.matches;
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, sel: string) {
      return sel === ':focus-visible' ? true : real.call(this, sel);
    });
  }

  it('opens at once on keyboard focus, and Escape closes it', () => {
    setup();
    keyboardFocusRing();
    act(() => { nameLink('Space Shuttle').focus(); });
    expect(card()).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(card()).toBeNull();
  });

  it('focus that is not the keyboard\'s (back from a pop-up opened by a click) opens nothing', () => {
    setup();
    act(() => { nameLink('Space Shuttle').focus(); });
    advance(1000);
    expect(card()).toBeNull();
  });

  it('keeps open while focus moves from the name onto the card', () => {
    setup();
    keyboardFocusRing();
    act(() => { nameLink('Space Shuttle').focus(); });
    const more = screen.getByRole('button', { name: /Click for more/ });
    act(() => { more.focus(); });
    advance(1000);
    expect(card()).not.toBeNull();
  });

  it('shows the game: picture, name, maker and kind, status, rating, owners, tables, all-time high', () => {
    const { ensure } = setup();
    fireEvent.mouseEnter(nameLink('Space Shuttle'));
    advance(HOVER_OPEN_MS);
    const c = card()!;
    expect(ensure).toHaveBeenCalledWith('gg-ss');
    expect(c.querySelector('img')).toHaveAttribute('src', '/img/gg-ss.png');
    expect(c).toHaveTextContent('Williams · 1984 · Solid state, 4 players, designed by Barry Oursler');
    expect(c).toHaveTextContent('Available to pick');
    expect(c).toHaveTextContent('4.1 from 4 ratings');
    // A count only, never names (owner ruling 2026-08-24).
    expect(c).toHaveTextContent('2 players on Arcaid have it');
    expect(c).toHaveTextContent('2 tables on VPS');
    expect(c).toHaveTextContent('v2.0 · Bord and 1 other');
    expect(c).toHaveTextContent('2,118,460');
  });

  it('a click anywhere on the card opens the game pop-up', () => {
    const { onOpen } = setup();
    fireEvent.mouseEnter(nameLink('Pool Sharks'));
    advance(HOVER_OPEN_MS);
    expect(card()).toHaveTextContent('On cooldown, 4 days left');
    fireEvent.click(card()!.querySelector('img')!);
    expect(onOpen).toHaveBeenCalledWith(POOL);
    expect(card()).toBeNull();
  });

  it('a click on the name or the picture opens the pop-up straight away', () => {
    const { onOpen } = setup();
    fireEvent.click(nameLink('Space Shuttle'));
    fireEvent.click(picture(/^More about Pool Sharks/));
    expect(onOpen.mock.calls.map(c => (c[0] as GameAvailabilityEntry).name)).toEqual(['Space Shuttle', 'Pool Sharks']);
  });
});

describe('Picks phone card preview (A51.4)', () => {
  function PhoneHarness({ onOpen }: { onOpen: (g: GameAvailabilityEntry) => void }) {
    return (
      <MemoryRouter>
        <PhoneCard onOpen={onOpen} />
      </MemoryRouter>
    );
  }
  function PhoneCard({ onOpen }: { onOpen: (g: GameAvailabilityEntry) => void }) {
    const [open, setOpen] = useToggle();
    return (
      <PickGameCard
        game={SHUTTLE}
        slug="room"
        owned={false}
        canPick
        turn={false}
        onPick={() => {}}
        onOpen={onOpen}
        info={INFO}
        ensure={() => {}}
        tapOpen={open}
        onTapPicture={setOpen}
      />
    );
  }

  it('a tap on the picture shows the preview in the card; a tap on it opens the pop-up', () => {
    const onOpen = vi.fn();
    render(<PhoneHarness onOpen={onOpen} />);
    const pic = screen.getByRole('button', { name: /^Preview Space Shuttle/ });
    expect(pic).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(pic);
    expect(pic).toHaveAttribute('aria-expanded', 'true');
    const preview = screen.getByTestId('picks-tap-preview');
    expect(preview).toHaveTextContent('Tap for more');
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(preview);
    expect(onOpen).toHaveBeenCalledWith(SHUTTLE);
  });

  it('a tap on the name opens the pop-up', () => {
    const onOpen = vi.fn();
    render(<PhoneHarness onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('link', { name: 'Space Shuttle' }));
    expect(onOpen).toHaveBeenCalledWith(SHUTTLE);
  });
});

function useToggle(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  return [on, () => setOn(v => !v)];
}
