import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PlayerNameLink from '../PlayerNameLink';
import RankLine from '../results/RankLine';
import { PlayerQuickViewProvider } from '../../contexts/PlayerQuickViewProvider';
import { usePlayerQuickView, type PlayerEntryLike } from '../../contexts/PlayerQuickViewContext';

// Regression (v2.13.16 black-screen bug): the player-name link is reused on
// admin pages (Settings live preview, admin Leaderboard) that deliberately do
// NOT mount PlayerQuickViewProvider. Pre-fix, usePlayerQuickView() threw
// "must be used inside PlayerQuickViewProvider", which crashed the entire
// admin page to a black screen. It must now degrade to a plain link.
describe('PlayerNameLink', () => {
  it('renders without a PlayerQuickViewProvider as a link to the player page (no crash)', () => {
    render(
      <MemoryRouter>
        <PlayerNameLink slug="rtx_pinball" entry={{ iscored_username: 'Ace' }} />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'Ace' });
    expect(link).toBeInTheDocument();
    expect(link.getAttribute('href')).toContain('/rtx_pinball/players/Ace');
  });
});

// A55 (owner 2026-12-26): the page behind a name is found by name, so an
// AtGames player nobody linked would open the room player who shares it.
describe('an unlinked AtGames player is plain text', () => {
  const name = (entry: PlayerEntryLike, extra = {}) => render(
    <MemoryRouter><PlayerNameLink slug="rtx" entry={entry} {...extra} /></MemoryRouter>,
  );

  it('has no link, no press look, and leaves the press to the row behind it', () => {
    const onClick = vi.fn();
    name({ iscored_username: 'Bob', discord_user_id: 'atgames:77' }, { onClick, className: 'text-primary hover:text-neon-cyan transition-colors' });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Bob').className).toBe('text-primary');
    fireEvent.click(screen.getByText('Bob'));
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each<[string, PlayerEntryLike]>([
    ['a linked AtGames player (the server resolved the account)', { iscored_username: 'Bob', discord_user_id: '400000000000000001' }],
    ['a linked one whose row still holds the AtGames id', { iscored_username: 'Bob', discord_user_id: 'atgames:77', atgames_unlinked: false }],
    ['an unlinked iScored player', { iscored_username: 'Bob', discord_user_id: 'iscored:bob' }],
    ['a player with no id at all', { iscored_username: 'Bob' }],
  ])('%s keeps the link', (_label, entry) => {
    name(entry);
    expect(screen.getByRole('link', { name: 'Bob' })).toHaveAttribute('href', '/rtx/players/Bob?from=rtx');
  });

  it('the server\'s own answer is enough when the id is not sent (recaps, stats)', () => {
    name({ iscored_username: 'Bob', discord_user_id: null, atgames_unlinked: true });
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('the quick view never opens for one', () => {
    function Opener() {
      const quickView = usePlayerQuickView();
      return <button onClick={() => quickView!.open({ slug: 'rtx', entry: { iscored_username: 'Bob', discord_user_id: 'atgames:77' } })}>open</button>;
    }
    render(<MemoryRouter><PlayerQuickViewProvider><Opener /></PlayerQuickViewProvider></MemoryRouter>);
    fireEvent.click(screen.getByText('open'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a results line shows the name without a link', () => {
    const line = { slug: 'rtx', rank: 1, username: 'Bob', label: 'Bob', score: 9000 };
    const { rerender } = render(<MemoryRouter><RankLine {...line} plainName /></MemoryRouter>);
    expect(screen.getByText('Bob')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<MemoryRouter><RankLine {...line} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Bob' })).toHaveAttribute('href', '/rtx/players/Bob');
  });
});
