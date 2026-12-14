import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ScoreList from '../ScoreList';
import type { RankedEntry } from '../../ScoreboardComponents';

/**
 * v2.190.0 (W22) — a scoreboard card row marks a witness-FLAGGED score (an
 * event round under 'flag' mode, where the score still ranks). Cards are tight,
 * so a verified or unwitnessed score shows nothing extra.
 */
const verdict = (status: 'verified' | 'flagged' | 'unwitnessed') => ({
  status, method: status === 'unwitnessed' ? null : 'session' as const,
  launchTs: null, exitTs: null, durationSec: null, table: null,
});

const entries: RankedEntry[] = [
  { rank: 1, discord_user_id: 'd1', iscored_username: 'tomato', score: 54692760, witness: verdict('flagged') },
  { rank: 2, discord_user_id: 'd2', iscored_username: 'bee', score: 700, witness: verdict('verified') },
  { rank: 3, discord_user_id: 'd3', iscored_username: 'cat', score: 600, witness: verdict('unwitnessed') },
  { rank: 4, discord_user_id: 'd4', iscored_username: 'dog', score: 500, verified: true },
];

describe('ScoreList witness mark', () => {
  it('marks only the flagged row', () => {
    render(
      <ScoreList
        entries={entries}
        hasMultiple={() => false}
        expandedPlayer={null}
        onTogglePlayer={() => {}}
      />,
    );
    const marks = screen.getAllByTestId('witness-flag-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute('title', 'Witness: this table was launched before the round opened');
  });

  it('draws its marks in the inks for a dark card, whatever the page theme (B18)', () => {
    render(<ScoreList entries={entries} />);
    expect(screen.getByTestId('witness-flag-mark').className).toContain('--sb-on-dark-warn');
    expect(screen.getByTestId('verified-mark').className).toContain('--sb-on-dark-ok');
  });

  it.each([
    ['Witness flagged: started before the round opened', 'Flagged by the Witness', 'this table was launched before the round opened'],
    ['Verified score', 'Verified score', 'Verified by an admin'],
  ])('"%s" opens its reason on a press, and the row it sits in does not open too (B43, B45)', async (name, heading, reason) => {
    const onTogglePlayer = vi.fn();
    const onRowExpandedClick = vi.fn();
    render(
      <ScoreList
        entries={entries}
        hasMultiple={() => true}
        expandedPlayer={null}
        onTogglePlayer={onTogglePlayer}
        onOpenQuickView={onRowExpandedClick}
      />,
    );
    // A real button, so the keyboard reaches it and Enter presses it.
    const mark = screen.getByRole('button', { name });
    expect(mark.tagName).toBe('BUTTON');
    fireEvent.click(mark);
    expect(await screen.findByTestId('chip-detail-text')).toHaveTextContent(reason);
    expect(screen.getByRole('dialog', { name: heading })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onTogglePlayer).not.toHaveBeenCalled();
    expect(onRowExpandedClick).not.toHaveBeenCalled();
  });
});
