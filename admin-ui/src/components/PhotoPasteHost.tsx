import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { isAdminPath } from '../lib/routeClass';
import { onPhotoPaste } from '../lib/pastePhoto';
import { holdPhoto, sweepExpiredPhoto } from '../lib/sharePhoto';
import { sweepExpiredResume } from '../lib/submissionResume';

/** Pages with no player in front of them, or in the middle of a login. */
const NO_PASTE_TOP_SEGMENTS = new Set(['login', 'superadmin', 'auth', 'invite', 'cabinet-frame']);

function takesPaste(pathname: string): boolean {
  if (isAdminPath(pathname)) return false;
  const parts = pathname.split('/').filter(Boolean);
  return !NO_PASTE_TOP_SEGMENTS.has(parts[0] ?? '') && parts[1] !== 'kiosk' && parts[1] !== 'login';
}

/**
 * B19 - Ctrl+V with a photo on the clipboard, on any player page: the photo is
 * kept and `/share` opens to ask which game it is for. An open submission
 * sheet and `/share` itself take the paste first (`onPhotoPaste` stacks); with
 * any other dialog open the paste is left alone, so a half-filled form is
 * never lost to a page change.
 *
 * Also throws out a shared photo, and a score form kept for a login (B52),
 * that nobody came back for within 24 hours.
 */
export default function PhotoPasteHost() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const latest = useRef({ pathname, navigate });
  useEffect(() => { latest.current = { pathname, navigate }; });

  useEffect(() => {
    sweepExpiredResume();
    void sweepExpiredPhoto();
  }, []);

  useEffect(() => onPhotoPaste(file => {
    const now = latest.current;
    if (!takesPaste(now.pathname)) return false;
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return false;
    holdPhoto(file);
    now.navigate('/share');
    return true;
  }), []);

  return null;
}
