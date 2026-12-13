import { describe, it, expect } from 'vitest';
import { looksLikeUserId } from '../looksLikeUserId';
import { playerName } from '../../components/ScoreboardComponents';

describe('a raw id is never a rendered name (B33)', () => {
  it('recognises ids', () => {
    expect(looksLikeUserId('google:109876543210987654321')).toBe(true);
    expect(looksLikeUserId('1342178162058068048')).toBe(true);
    expect(looksLikeUserId('Wyo')).toBe(false);
  });
  it('playerName falls back to a neutral label, and keeps a real alias', () => {
    expect(playerName({ iscored_username: 'google:1098765432109876543', display_name: null })).toBe('A player');
    expect(playerName({ iscored_username: 'google:1', display_name: 'Wyo' })).toBe('Wyo');
    expect(playerName({ iscored_username: 'TiltMaster' })).toBe('TiltMaster');
  });
});
