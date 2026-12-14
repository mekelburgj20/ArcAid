// @vitest-environment node
// Node's own File, Response and BroadcastChannel (jsdom's File is not one a Response can read).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SharePhoto from '../sharePhoto';

/**
 * B19 - the one photo waiting for its game: kept through a page load, one at a
 * time, gone on submit, remove, sign-out and after 24 hours, and two tabs that
 * never delete each other's.
 */

const HOUR = 60 * 60 * 1000;

function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  return {
    stores,
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name)!;
      return {
        match: async (key: string) => entries.get(key)?.clone(),
        put: async (key: string, res: Response) => { entries.set(key, res); },
        delete: async (key: string) => entries.delete(key),
      };
    },
    has: async (name: string) => stores.has(name),
  };
}

const photo = (name = 'score.jpg', bytes = 7) => new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' });

/** A fresh copy of the module: a new page load, or another tab. */
async function openTab(): Promise<typeof SharePhoto> {
  vi.resetModules();
  return import('../sharePhoto');
}

let storage: ReturnType<typeof fakeCaches>;
const stashed = () => storage.stores.get('arcaid-share-v1')?.size ?? 0;

beforeEach(() => {
  storage = fakeCaches();
  vi.stubGlobal('caches', storage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the waiting photo', () => {
  it('is kept in memory: leaving /share and coming back finds it, with nothing stored', async () => {
    const tab = await openTab();
    const held = tab.holdPhoto(photo());
    expect(tab.heldPhoto()).toEqual(held);
    expect(stashed()).toBe(0);
  });

  it('survives a page load (the login) once stashed: same photo, name, type and id', async () => {
    const before = await openTab();
    const held = before.holdPhoto(photo('Ma photo é.jpg', 9));
    expect(await before.stashPhoto(held)).toBe(true);

    const after = await openTab();
    expect(after.heldPhoto()).toBeNull();
    const back = await after.takeStashedPhoto();
    expect(back).toMatchObject({ id: held.id });
    expect(back!.file).toMatchObject({ name: 'Ma photo é.jpg', type: 'image/jpeg', size: 9 });
    expect(after.heldPhoto()).toEqual(back);
  });

  it('is one at a time: the newest replaces the last', async () => {
    const tab = await openTab();
    await tab.stashPhoto(tab.holdPhoto(photo('old.jpg')));
    await tab.stashPhoto(tab.holdPhoto(photo('new.jpg')));
    expect(stashed()).toBe(1);
    expect((await tab.takeStashedPhoto())!.file.name).toBe('new.jpg');
  });

  it('is gone once submitted or removed', async () => {
    const tab = await openTab();
    const held = tab.holdPhoto(photo());
    await tab.stashPhoto(held);
    await tab.dropPhoto(held.id);
    expect(tab.heldPhoto()).toBeNull();
    expect(stashed()).toBe(0);
  });

  it('is gone on sign-out, whoever shared it', async () => {
    const tab = await openTab();
    await tab.stashPhoto(tab.holdPhoto(photo()));
    await tab.dropAnyPhoto();
    expect(tab.heldPhoto()).toBeNull();
    expect(stashed()).toBe(0);
  });

  it('lasts 24 hours and no longer', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 14), toFake: ['Date'] });
    const tab = await openTab();
    await tab.stashPhoto(tab.holdPhoto(photo()));

    vi.setSystemTime(Date.now() + 23 * HOUR);
    await tab.sweepExpiredPhoto();
    expect(stashed()).toBe(1);

    vi.setSystemTime(Date.now() + 2 * HOUR);
    expect(await (await openTab()).takeStashedPhoto()).toBeNull();
    expect(stashed()).toBe(0);
  });

  it('is swept on any later visit to Arcaid, not only to /share', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 14), toFake: ['Date'] });
    const tab = await openTab();
    await tab.stashPhoto(tab.holdPhoto(photo()));
    vi.setSystemTime(Date.now() + 25 * HOUR);
    await (await openTab()).sweepExpiredPhoto();
    expect(stashed()).toBe(0);
  });

  it('the sweep makes no empty storage in a browser that never shared a photo', async () => {
    await (await openTab()).sweepExpiredPhoto();
    expect(storage.stores.size).toBe(0);
  });

  it('says so when the browser will not keep it, or has no storage at all', async () => {
    const tab = await openTab();
    const held = tab.holdPhoto(photo());
    vi.stubGlobal('caches', { ...storage, open: async () => { throw new Error('denied'); } });
    expect(await tab.stashPhoto(held)).toBe(false);
    vi.stubGlobal('caches', undefined);
    expect(await tab.stashPhoto(held)).toBe(false);
    expect(await tab.takeStashedPhoto()).toBeNull();
    await expect(tab.dropAnyPhoto()).resolves.toBeUndefined();
    await expect(tab.sweepExpiredPhoto()).resolves.toBeUndefined();
  });
});

describe('two tabs', () => {
  it('a tab done with its own photo leaves the newer one of another tab alone', async () => {
    const a = await openTab();
    const old = a.holdPhoto(photo('old.jpg'));
    await a.stashPhoto(old);
    const b = await openTab();
    const newer = b.holdPhoto(photo('newer.jpg'));
    await b.stashPhoto(newer);

    await a.dropPhoto(old.id);
    expect(stashed()).toBe(1);
    expect(b.heldPhoto()).toEqual(newer);
  });

  it('submitting in one tab takes the same photo out of the other', async () => {
    const a = await openTab();
    await a.stashPhoto(a.holdPhoto(photo()));
    const b = await openTab();
    const same = await b.takeStashedPhoto();
    const told = vi.fn();
    b.onPhotoDroppedElsewhere(told);

    await a.dropPhoto(same!.id);
    await vi.waitFor(() => expect(told).toHaveBeenCalledWith(same!.id));
    expect(b.heldPhoto()).toBeNull();
  });

  it('signing out in one tab takes the photo out of the other', async () => {
    const a = await openTab();
    const b = await openTab();
    b.holdPhoto(photo());
    const told = vi.fn();
    b.onPhotoDroppedElsewhere(told);
    await a.dropAnyPhoto();
    await vi.waitFor(() => expect(told).toHaveBeenCalledWith(null));
    expect(b.heldPhoto()).toBeNull();
  });
});
