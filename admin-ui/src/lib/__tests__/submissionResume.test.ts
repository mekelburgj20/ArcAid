import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeResume, findResume, forgetResume, keepForLogin, RESUME_PARAM, RESUME_STORAGE_KEY,
  sweepExpiredResume, scorePagePath, type SubmissionResume,
} from '../submissionResume';
import { SHARE_MAX_AGE_MS } from '../sharePhoto';

/**
 * B52 - the score form kept across a login: what is kept, the address it comes
 * back to, that only this browser's record opens, and that it expires and
 * clears. Typed values never reach the address.
 */

const target = { kind: 'tournament', roomId: 'r1', gameName: 'Bad Cats' } as const;
const typed = { score: '1,234,567', engine: 'vpx', device: 'desktop', excludeFromGlobal: true };
const form = { target, roomSlug: 'rtx', discordEnabled: true, ownerId: '42', typed };

const stored = (): SubmissionResume | null => JSON.parse(localStorage.getItem(RESUME_STORAGE_KEY) ?? 'null');

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/rtx/games/Bad%20Cats?tab=scores');
});
afterEach(() => vi.useRealTimers());

describe('keepForLogin', () => {
  it('keeps the typed values in this browser and returns to the same page with only a marker', async () => {
    const kept = await keepForLogin(form, null);
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    const record = stored()!;
    expect(record.typed).toEqual(typed);
    expect(record.ownerId).toBe('42');
    expect(kept.id).toBe(record.id);
    expect(kept.returnPath).toBe(`/rtx/games/Bad%20Cats?tab=scores&${RESUME_PARAM}=${record.id}`);
    // Nothing the player typed is in the address.
    expect(kept.returnPath).not.toContain('1,234,567');
    expect(kept.returnPath).not.toContain('1234567');
    expect(kept.returnPath).not.toContain('vpx');
  });

  it('keeps one form at a time', async () => {
    await keepForLogin(form, null);
    const first = stored()!.id;
    await keepForLogin({ ...form, typed: { ...typed, score: '9' } }, null);
    expect(stored()!.id).not.toBe(first);
    expect(stored()!.typed.score).toBe('9');
  });

  it('does not stack the marker when the page already carries one', async () => {
    window.history.replaceState(null, '', `/scoreboard?${RESUME_PARAM}=old`);
    const kept = await keepForLogin(form, null);
    expect(kept.ok && kept.returnPath.match(/submit-resume/g)).toHaveLength(1);
  });
});

describe('coming back', () => {
  it('opens the form the marker names, and only that one', async () => {
    const kept = await keepForLogin(form, null);
    if (!kept.ok || !kept.id) throw new Error('not kept');
    expect(findResume(kept.id)?.typed).toEqual(typed);
    expect(findResume('somebody-elses-id')).toBeNull();
    expect(findResume(null)).toBeNull();
  });

  it('consuming the record removes it, so a reload does not reopen the form', async () => {
    const kept = await keepForLogin(form, null);
    if (!kept.ok || !kept.id) throw new Error('not kept');
    consumeResume(kept.id);
    expect(localStorage.getItem(RESUME_STORAGE_KEY)).toBeNull();
    expect(findResume(kept.id)).toBeNull();
  });

  it('a marker with no record kept in this browser opens nothing', () => {
    expect(findResume('1-abc')).toBeNull();
  });

  it('a damaged or foreign record opens nothing', () => {
    localStorage.setItem(RESUME_STORAGE_KEY, '{not json');
    expect(findResume('x')).toBeNull();
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify({
      id: 'x', at: Date.now(), typed, target: { kind: 'global', gameName: 'X' },
    }));
    expect(findResume('x')).toBeNull();
  });
});

describe('expiry and clearing', () => {
  it('is gone after 24 hours', async () => {
    vi.useFakeTimers();
    const kept = await keepForLogin(form, null);
    if (!kept.ok || !kept.id) throw new Error('not kept');
    vi.advanceTimersByTime(SHARE_MAX_AGE_MS - 1000);
    expect(findResume(kept.id)).not.toBeNull();
    vi.advanceTimersByTime(2000);
    expect(findResume(kept.id)).toBeNull();
  });

  it('the sweep removes an expired record and leaves a fresh one', async () => {
    vi.useFakeTimers();
    await keepForLogin(form, null);
    sweepExpiredResume();
    expect(stored()).not.toBeNull();
    vi.advanceTimersByTime(SHARE_MAX_AGE_MS + 1000);
    sweepExpiredResume();
    expect(stored()).toBeNull();
  });

  it('forgetResume clears it (cancel, submit, sign-out)', async () => {
    await keepForLogin(form, null);
    await forgetResume();
    expect(stored()).toBeNull();
  });

  it('forgetting by id leaves another form alone', async () => {
    await keepForLogin(form, null);
    await forgetResume('another-id');
    expect(stored()).not.toBeNull();
  });
});

describe('scorePagePath', () => {
  it('names the page a score lands on', () => {
    expect(scorePagePath({ kind: 'global', globalGameId: 'g9', gameName: 'X' }, undefined, 'Ann')).toBe('/games/g9');
    expect(scorePagePath(target, 'rtx', 'Ann B')).toBe('/rtx/games/Bad%20Cats?highlight=Ann%20B');
    expect(scorePagePath(target, undefined, 'Ann')).toBe('/');
  });
});
