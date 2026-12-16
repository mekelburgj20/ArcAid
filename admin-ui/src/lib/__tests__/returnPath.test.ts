import { describe, expect, it } from 'vitest';
import { safeReturnPath } from '../returnPath';

/** B52 - a login may only send the player back to a page of this site. */
describe('safeReturnPath', () => {
  it('keeps a page of this site, with its query and hash', () => {
    expect(safeReturnPath('/rtx/games/Bad%20Cats?highlight=Ann&submit-resume=1-x#top'))
      .toBe('/rtx/games/Bad%20Cats?highlight=Ann&submit-resume=1-x#top');
    expect(safeReturnPath('/share')).toBe('/share');
    expect(safeReturnPath('/')).toBe('/');
  });

  it.each([
    ['a full URL', 'https://evil.example/x'],
    ['a protocol-relative URL', '//evil.example'],
    ['a protocol-relative URL with a path', '//evil.example/path'],
    ['a backslash pair a browser reads as two slashes', '/\\evil.example'],
    ['a double backslash', '\\\\evil.example'],
    ['a dot segment that resolves to two slashes', '/.//evil.example'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a data: URL', 'data:text/html,<b>x</b>'],
    ['a relative path with no leading slash', 'rtx/lobby'],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ])('refuses %s', (_name, path) => {
    expect(safeReturnPath(path as string | null | undefined)).toBeNull();
  });
});
