import { describe, it, expect } from 'vitest';
import { banLiftedText } from '../banText';

describe('banLiftedText', () => {
  it('says what came back and what another ban still hides', () => {
    expect(banLiftedText({ restoredCount: 0, stillHiddenCount: 0 })).toBe('Ban lifted.');
    expect(banLiftedText({ restoredCount: 3, stillHiddenCount: 0 })).toBe('Ban lifted. Their hidden scores and comments are shown again.');
    expect(banLiftedText({ restoredCount: 3, stillHiddenCount: 1 })).toBe('Ban lifted. Their hidden scores and comments are shown again. Some stay hidden because another ban is still active.');
    expect(banLiftedText({ restoredCount: 0, stillHiddenCount: 2 })).toBe('Ban lifted. Their scores and comments stay hidden because another ban is still active.');
  });
});
