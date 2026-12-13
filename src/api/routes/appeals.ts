import { Router, type Response } from 'express';
import { logError } from '../../utils/logger.js';
import { requireAuth, requireDiscordUser, requireSuperAdmin } from '../middleware.js';
import { writeLimiter } from '../rateLimit.js';
import { StandingsAppealDecisionSchema, StandingsAppealSchema } from '../schemas.js';
import { validate } from '../validate.js';
import { StandingsAppealError, StandingsAppealService, type AppealErrorCode } from '../../services/StandingsAppealService.js';

/**
 * Appeals against the Arcaid standard (B32.3, ADR 0044 decision 5). Mounted at
 * `/api`.
 *
 * Player (`/me/standings/appeals/:scoreId`): only the score's own player gets
 * anything but a 404. The logs an appeal needs are asked for through the
 * existing `POST /me/witness/devices/:id/log-requests`; the appeal sends them.
 * Super admin (`/admin/standings/appeals`): the queue and the decision. The
 * bundle is downloaded through the existing `/admin/witness/shared-logs/:id/download`.
 */
const router = Router();

const STATUS: Record<AppealErrorCode, number> = {
    NOT_FOUND: 404, PASSES: 409, CLOSED: 409, ALREADY_APPEALED: 409, NO_DEVICE: 409, LOGS_NEEDED: 409, DECIDED: 409, SCORE_GONE: 409,
};

function fail(res: Response, error: unknown, where: string): void {
    if (error instanceof StandingsAppealError) {
        res.status(STATUS[error.code]).json({ error: error.message, code: error.code });
        return;
    }
    logError(`API Error (${where}):`, error);
    res.status(500).json({ error: 'Internal Server Error' });
}

router.get('/me/standings/appeals/:scoreId', requireDiscordUser, async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await StandingsAppealService.form(req.user!.discordId!, req.params.scoreId as string));
    } catch (error) {
        fail(res, error, 'GET /api/me/standings/appeals/:scoreId');
    }
});

router.post('/me/standings/appeals/:scoreId', writeLimiter, requireDiscordUser, async (req, res) => {
    try {
        const body = validate(StandingsAppealSchema, req.body);
        if ('error' in body) { res.status(400).json({ error: body.error }); return; }
        res.status(201).json(await StandingsAppealService.submit(
            req.user!.discordId!, req.params.scoreId as string, body.data, { correlationId: req.correlationId || '' },
        ));
    } catch (error) {
        fail(res, error, 'POST /api/me/standings/appeals/:scoreId');
    }
});

router.get('/admin/standings/appeals', requireAuth, requireSuperAdmin, async (_req, res) => {
    try {
        res.json(await StandingsAppealService.listForOperator());
    } catch (error) {
        fail(res, error, 'GET /api/admin/standings/appeals');
    }
});

/** The number beside Appeals in the super-admin menu. */
router.get('/admin/standings/appeals/pending-count', requireAuth, requireSuperAdmin, async (_req, res) => {
    try {
        res.json({ count: await StandingsAppealService.pendingCount() });
    } catch (error) {
        fail(res, error, 'GET /api/admin/standings/appeals/pending-count');
    }
});

router.post('/admin/standings/appeals/:id/decision', requireAuth, requireSuperAdmin, async (req, res) => {
    try {
        const body = validate(StandingsAppealDecisionSchema, req.body);
        if ('error' in body) { res.status(400).json({ error: body.error }); return; }
        await StandingsAppealService.decide(Number(req.params.id), body.data, {
            userId: req.user!.discordId ?? null,
            name: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            ip: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlationId: req.correlationId || '',
        });
        res.json({ success: true });
    } catch (error) {
        fail(res, error, 'POST /api/admin/standings/appeals/:id/decision');
    }
});

export default router;
