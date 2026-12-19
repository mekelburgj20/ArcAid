import { afterEach, describe, expect, it } from 'vitest';
import { useEffect } from 'react';
import { act, render } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import PhotoPasteHost from '../PhotoPasteHost';
import { heldPhoto } from '../../lib/sharePhoto';
import { dropAnyPhoto } from '../../lib/sharePhoto';

/** B19 - Ctrl+V with a photo, on any player page, opens /share with it. */

const image = new File(['x'], 'shot.png', { type: 'image/png' });
let path = '';
function Where() { const at = useLocation().pathname; useEffect(() => { path = at; }); return null; }

function paste(at: string) {
  const view = render(<MemoryRouter initialEntries={[at]}><PhotoPasteHost /><Where /></MemoryRouter>);
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.assign(event, { clipboardData: { files: [image], items: [] } });
  act(() => { document.body.dispatchEvent(event); });
  return view;
}

afterEach(async () => {
  document.querySelectorAll('[data-fake]').forEach(el => el.remove());
  await dropAnyPhoto();
});

describe('PhotoPasteHost', () => {
  it.each(['/', '/rtx_pinball', '/rtx_pinball/stats', '/scoreboard', '/my-stats'])('on %s keeps the photo and opens /share', at => {
    paste(at);
    expect(path).toBe('/share');
    expect(heldPhoto()?.file).toBe(image);
  });

  it.each(['/admin/rooms', '/rtx/admin/settings', '/rtx/kiosk', '/rtx/login', '/superadmin', '/cabinet-frame'])('does nothing on %s', at => {
    paste(at);
    expect(path).toBe(at);
    expect(heldPhoto()).toBeNull();
  });

  it('does not pull the page away from an open dialog', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.dataset.fake = '';
    document.body.append(dialog);
    paste('/rtx');
    expect(path).toBe('/rtx');
  });
});
