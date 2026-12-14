import type { Express, Request, Response } from 'express';

/**
 * B19 - the server's half of "share a photo to Arcaid", which is to keep
 * nothing. On Android the share sheet POSTs the photo to `/share-target`
 * (`share_target` in `admin-ui/public/manifest.json`) and the service worker
 * answers on the phone itself, so the photo never leaves it. The POST reaches
 * the server only when that worker is not there (site data cleared, its first
 * install not finished). Then the body is read and thrown away, and the player
 * lands on the `/share` page, which says what happened and how to go on. That
 * page load puts the worker back, so the next share works.
 */

/** Past this the rest of the body is not read: the answer goes out and the connection closes. */
export const SHARE_DRAIN_MAX_BYTES = 64 * 1024 * 1024;

export const SHARE_NOT_READY_PATH = '/share?problem=not-ready';

export function shareTargetHandler(req: Request, res: Response): void {
    let seen = 0;
    let answered = false;
    const answer = (): void => {
        if (answered || res.headersSent) return;
        answered = true;
        res.setHeader('Cache-Control', 'no-store');
        // 303: the browser follows with a GET, so a reload never posts the photo again.
        res.redirect(303, SHARE_NOT_READY_PATH);
    };
    req.on('data', (chunk: Buffer) => {
        seen += chunk.length;
        if (seen <= SHARE_DRAIN_MAX_BYTES || answered) return;
        res.setHeader('Connection', 'close');
        answer();
        req.pause();
    });
    req.on('end', answer);
    req.on('error', () => { answered = true; });
}

/** Mounts the POST only; a GET of the same path is the app's own page. */
export function mountShareTarget(app: Express): void {
    app.post('/share-target', shareTargetHandler);
}
