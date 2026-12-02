import { describe, it, expect } from 'vitest';
import {
  MIDNIGHT_RESULT_TEXT, counterText, deviceTimeText, midnightLabel, midnightLabelFor, settingText, utcOffsetText,
  type MidnightMap,
} from '../midnight';

/** W123 - the words of the midnight rule: facts, and never a chip that says a game was not one. */
describe('midnight words', () => {
  const MAP: MidnightMap = { '7': { by: 'counted' }, '8': { by: 'clock' } };

  it('a board row gets a chip only when it is a midnight game', () => {
    expect(midnightLabelFor(MAP, 7)!.label).toBe('Midnight Madness');
    expect(midnightLabelFor(MAP, '8')!.label).toBe('In play at midnight');
    for (const row of [9, null, undefined]) expect(midnightLabelFor(MAP, row)).toBeNull();
    expect(midnightLabelFor(null, 7)).toBeNull();
    expect(midnightLabelFor({ '7': { by: 'cleared' as never } }, 7)).toBeNull();
    for (const other of ['cleared', 'not_counted', 'outside', 'not_checked', 'constructor', null, undefined]) {
      expect(midnightLabel(other)).toBeNull();
    }
  });

  it('says what happened, that the score counts on a board, and nothing about blame', () => {
    expect(midnightLabelFor(MAP, 7)!.title).toMatch(/counter of Midnight Madness went up.*still counts/);
    expect(midnightLabelFor(MAP, 8)!.title).toMatch(/device's own clock.*basic mode.*still counts/);
    // Off a board ("Where your plays went") the play may not count, so the chip does not say so.
    expect(midnightLabel('clock')!.title).not.toMatch(/counts/);
    const words = [...Object.values(MIDNIGHT_RESULT_TEXT), midnightLabel('counted')!.title, midnightLabel('clock')!.title].join(' ');
    expect(words).not.toMatch(/cheat|suspic|flag|violat|unfair/i);
  });

  it('offsets and device times', () => {
    expect([-480, 345, 0, -210].map(utcOffsetText)).toEqual(['UTC-08:00', 'UTC+05:45', 'UTC+00:00', 'UTC-03:30']);
    const ended = Date.parse('2026-12-01T08:04:48Z') / 1000;
    expect(deviceTimeText(ended, -480)).toBe('2026-12-01 00:04:48');
    expect(deviceTimeText(ended, 0)).toBe('2026-12-01 08:04:48');
    expect(deviceTimeText(ended, null)).toBe('2026-12-01 08:04:48 UTC');
    expect(deviceTimeText(1e18, 0)).toBe('not a usable time');
  });

  it('what the device reported, an absent part as "not reported"', () => {
    expect(counterText({ ran: true })).toMatch(/went up during this game/);
    expect(counterText({ ran: false })).toMatch(/did not go up/);
    expect(counterText({ ran_span: true })).toMatch(/decides nothing/);
    expect(counterText(null)).toBe('not reported');
    expect(settingText({ setting: 'off', adjustment: 'A.2 14 Special Mode' })).toBe('off (A.2 14 Special Mode)');
    expect(settingText({ setting: 'on' })).toBe('on');
    expect(settingText({ ran: true })).toBe('not reported');
  });
});
