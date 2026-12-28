import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ConfirmQuestion } from './useConfirm';

/**
 * Ask before leaving a form page with unsaved changes (S8; shared by Room and
 * Global Settings since G22).
 *
 * Closing the tab, a refresh or the address bar gets the browser's own prompt.
 * In-app links get ours: React Router v7 runs here in declarative
 * <BrowserRouter> mode, which has no useBlocker, so clicks on in-app <a> (the
 * layout's <Link>s render to anchors) are caught at capture phase. Only while
 * dirty; modifier and middle clicks, new-tab and download anchors, hash links
 * and other sites are left alone. Browser back / forward is NOT guarded
 * (declarative mode has no clean hook for it).
 *
 * `onLeave` runs after "Leave page", before the navigation: mark the page clean.
 */
export function useUnsavedGuard(
  isDirty: boolean,
  ask: (question: ConfirmQuestion) => Promise<boolean>,
  onLeave: () => void,
) {
  const navigate = useNavigate();

  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as HTMLElement)?.closest?.('a');
      if (!anchor) return;
      if (anchor.target && anchor.target !== '_self') return;
      if (anchor.hasAttribute('download')) return;
      const rawHref = anchor.getAttribute('href');
      if (!rawHref || rawHref.startsWith('#')) return;
      let dest: URL;
      try { dest = new URL(anchor.href, window.location.origin); } catch { return; }
      if (dest.origin !== window.location.origin) return;
      if (dest.pathname === window.location.pathname && dest.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      void ask({
        title: 'Leave this page without saving?', message: 'You have unsaved changes.', confirmLabel: 'Leave page', tone: 'pink',
      }).then(leave => {
        if (!leave) return;
        onLeave();
        navigate(dest.pathname + dest.search + dest.hash);
      });
    };
    document.addEventListener('click', handler, true);
    return () => document.removeEventListener('click', handler, true);
  }, [isDirty, navigate, ask, onLeave]);
}
