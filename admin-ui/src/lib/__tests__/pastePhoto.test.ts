import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIPBOARD_NO_IMAGE, CLIPBOARD_REFUSED, CLIPBOARD_UNSUPPORTED, canPasteWithButton, onPhotoPaste, readPhotoFromClipboard,
} from '../pastePhoto';

/** B19 - a photo off the clipboard: the button (phones) and Ctrl+V (desktop). */

function clipboard(read: (() => Promise<unknown>) | undefined) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: read ? { read } : undefined });
}
const item = (blobs: Record<string, Blob>) => ({
  types: Object.keys(blobs),
  getType: async (type: string) => blobs[type],
});
const png = new Blob(['png'], { type: 'image/png' });

afterEach(() => {
  clipboard(undefined);
  document.body.innerHTML = '';
});

describe('the Paste a photo button', () => {
  it('reads the image, also when text was copied with it', async () => {
    clipboard(async () => [item({ 'text/html': new Blob(['<b>'], { type: 'text/html' }), 'image/png': png })]);
    expect(canPasteWithButton()).toBe(true);
    const read = await readPhotoFromClipboard();
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.file).toMatchObject({ name: 'pasted-photo.png', type: 'image/png', size: 3 });
  });

  it('hands over a copied HEIC photo as it is; the page converts it', async () => {
    clipboard(async () => [item({ 'image/heic': new Blob(['h'], { type: 'image/heic' }) })]);
    const read = await readPhotoFromClipboard();
    expect(read.ok && read.file.type).toBe('image/heic');
  });

  it('says so when the clipboard is refused', async () => {
    clipboard(async () => { throw new DOMException('no', 'NotAllowedError'); });
    expect(await readPhotoFromClipboard()).toEqual({ ok: false, message: CLIPBOARD_REFUSED });
  });

  it.each([
    ['text only', async () => [item({ 'text/plain': new Blob(['hi'], { type: 'text/plain' }) })]],
    ['nothing', async () => []],
    ['an empty image', async () => [item({ 'image/png': new Blob([], { type: 'image/png' }) })]],
    ['something unreadable', async () => { throw new DOMException('no', 'DataError'); }],
  ])('says there is no photo when the clipboard holds %s', async (_what, read) => {
    clipboard(read);
    expect(await readPhotoFromClipboard()).toEqual({ ok: false, message: CLIPBOARD_NO_IMAGE });
  });

  it('is not offered where the browser has no way to do it', async () => {
    expect(canPasteWithButton()).toBe(false);
    expect(await readPhotoFromClipboard()).toEqual({ ok: false, message: CLIPBOARD_UNSUPPORTED });
  });
});

describe('Ctrl+V', () => {
  const image = new File(['x'], 'shot.png', { type: 'image/png' });
  function paste(files: File[]) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { files, items: [] } });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  }

  it('gives the image to the newest listener only', () => {
    const page = vi.fn();
    const sheet = vi.fn();
    const offPage = onPhotoPaste(page);
    const offSheet = onPhotoPaste(sheet);
    expect(paste([image]).defaultPrevented).toBe(true);
    expect(sheet).toHaveBeenCalledWith(image);
    expect(page).not.toHaveBeenCalled();
    offSheet();
    paste([image]);
    expect(page).toHaveBeenCalledTimes(1);
    offPage();
    paste([image]);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('ignores a paste with no image', () => {
    const take = vi.fn();
    const off = onPhotoPaste(take);
    expect(paste([new File(['t'], 'a.txt', { type: 'text/plain' })]).defaultPrevented).toBe(false);
    expect(paste([]).defaultPrevented).toBe(false);
    expect(take).not.toHaveBeenCalled();
    off();
  });

  it.each([
    ['<input id="f" />', false],
    ['<input id="f" type="search" />', false],
    ['<textarea id="f"></textarea>', false],
    ['<div id="f" tabindex="0" contenteditable="true"></div>', false],
    ['<button id="f">Submit</button>', true],
    ['<input id="f" type="checkbox" />', true],
  ])('with focus in %s it takes the image: %s', (html, taken) => {
    document.body.innerHTML = html;
    document.getElementById('f')!.focus();
    const take = vi.fn();
    const off = onPhotoPaste(take);
    expect(paste([image]).defaultPrevented).toBe(taken);
    expect(take).toHaveBeenCalledTimes(taken ? 1 : 0);
    off();
  });

  it('leaves the paste alone when the listener does not want it', () => {
    const off = onPhotoPaste(() => false);
    expect(paste([image]).defaultPrevented).toBe(false);
    off();
  });
});
