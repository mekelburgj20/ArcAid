import { Router } from 'express';
import { logError } from '../../utils/logger.js';
import { requireDiscordUser } from '../middleware.js';
import { writeLimiter } from '../rateLimit.js';
import { StandingsProfileSchema } from '../schemas.js';
import { PlayerAttributesService, StandingsProfileError } from '../../services/PlayerAttributesService.js';

/**
 * The Standings profile (B32.5, ADR 0044 decision 6). Mounted at `/api`.
 *
 * Country, state and birth decade go to the player themself and nobody else. No
 * answer here repeats what was sent, and nothing sent is logged: a page that posts
 * a birth year by mistake gets fixed words back and leaves no trace of it.
 */
const router = Router();

router.get('/me/standings-profile', requireDiscordUser, async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await PlayerAttributesService.get(req.user!.discordId!));
    } catch (error) {
        logError('API Error (GET /api/me/standings-profile):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.patch('/me/standings-profile', writeLimiter, requireDiscordUser, async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'private, no-store');
        const body = StandingsProfileSchema.safeParse(req.body);
        if (!body.success) {
            res.status(400).json({
                error: 'Send only country, state, birth_decade (a decade, never a year), show_country, show_state or show_decade.',
                code: 'INVALID',
            });
            return;
        }
        res.json(await PlayerAttributesService.update(req.user!.discordId!, body.data));
    } catch (error) {
        if (error instanceof StandingsProfileError) {
            res.status(error.code === 'INVALID' ? 400 : 409)
                .json({ error: error.message, code: error.code, ...(error.changeAt ? { change_at: error.changeAt } : {}) });
            return;
        }
        logError('API Error (PATCH /api/me/standings-profile):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

/**
 * GET /api/global/board-groups: the country, state and decade boards with somebody
 * on them, as `?slice=` values, so the picker lists no empty ones. Public, like the
 * boards. Never cached: a board empties the moment its last player leaves it.
 */
router.get('/global/board-groups', async (_req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ boards: await PlayerAttributesService.boardsInUse() });
    } catch (error) {
        logError('API Error (GET /api/global/board-groups):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
