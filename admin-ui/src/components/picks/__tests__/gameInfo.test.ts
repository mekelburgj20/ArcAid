import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useGameInfo } from '../gameInfo';

/**
 * A51.4: the Picks page's per-game cache. A game's facts and its tables are
 * fetched once each; a fetch that failed is forgotten, so the next card or
 * pop-up that opens on the game asks again.
 */

const META = { manufacturer: 'Williams', year: 1984, platforms: ['vpx'], subtype: 'SS', players: 4, designers: [], themes: [], features: [], wheel_image_path: '' };

function stubFetch(failMetaTimes: number, failTablesTimes = 0) {
  let metaFails = failMetaTimes;
  let tableFails = failTablesTimes;
  const fetchMock = vi.fn((url: string) => {
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const bad = () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) });
    if (url.endsWith('/tables')) {
      if (tableFails > 0) { tableFails--; return bad(); }
      return ok({ hasRom: false, tables: [] });
    }
    if (metaFails > 0) { metaFails--; return bad(); }
    return ok(META);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

const metaCalls = (f: ReturnType<typeof stubFetch>) => f.mock.calls.filter(c => String(c[0]) === '/api/global/games/gg-ss').length;
const tableCalls = (f: ReturnType<typeof stubFetch>) => f.mock.calls.filter(c => String(c[0]).endsWith('/tables')).length;

describe('useGameInfo (A51.4)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('fetches a game\'s facts once while they load and once they are in', async () => {
    const fetchMock = stubFetch(0);
    const { result } = renderHook(() => useGameInfo());
    act(() => { result.current.ensure('gg-ss'); result.current.ensure('gg-ss'); });
    await waitFor(() => expect(result.current.view('gg-ss').meta).not.toBeNull());
    act(() => { result.current.ensure('gg-ss'); });
    expect(metaCalls(fetchMock)).toBe(1);
    expect(tableCalls(fetchMock)).toBe(1);
  });

  it('asks for the facts again on the next open after a failed fetch', async () => {
    const fetchMock = stubFetch(1);
    const { result } = renderHook(() => useGameInfo());
    act(() => { result.current.ensure('gg-ss'); });
    await waitFor(() => expect(metaCalls(fetchMock)).toBe(1));
    // Let the failure settle.
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(result.current.view('gg-ss').meta).toBeNull();

    act(() => { result.current.ensure('gg-ss'); });
    await waitFor(() => expect(result.current.view('gg-ss').meta?.players).toBe(4));
    expect(metaCalls(fetchMock)).toBe(2);
  });

  it('asks for the tables again after a failed fetch, too', async () => {
    const fetchMock = stubFetch(0, 1);
    const { result } = renderHook(() => useGameInfo());
    act(() => { result.current.ensure('gg-ss'); });
    await waitFor(() => expect(result.current.view('gg-ss').tablesFailed).toBe(true));
    act(() => { result.current.ensure('gg-ss'); });
    await waitFor(() => expect(result.current.view('gg-ss').tables).toEqual([]));
    expect(result.current.view('gg-ss').tablesFailed).toBe(false);
    expect(tableCalls(fetchMock)).toBe(2);
  });
});
