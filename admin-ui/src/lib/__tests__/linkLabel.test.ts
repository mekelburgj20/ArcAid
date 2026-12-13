import { describe, it, expect } from 'vitest';
import { linkLabel } from '../linkLabel';

describe('linkLabel (B34)', () => {
  it('names the provider and the date, never an id', () => {
    const label = linkLabel('Google account', '2026-11-02 14:03:00');
    expect(label).toMatch(/^Google account, linked /);
    expect(label).not.toMatch(/google:|\d{15}/);
  });
  it('falls back to the provider alone without a usable date', () => {
    expect(linkLabel('AtGames account', null)).toBe('AtGames account');
    expect(linkLabel('AtGames account', 'not a date')).toBe('AtGames account');
  });
});
