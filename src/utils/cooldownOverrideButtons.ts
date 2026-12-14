import type { MessageButtons } from './discord.js';

/**
 * The buttons of the cooldown exception flow (A6). Everything a press needs is
 * in the button's id, so a button on a post from before a restart still works.
 * `discord/cooldownOverrideButtons.ts` answers them and checks who pressed.
 */
const PREFIX = 'cdx';
/** Discord's cap on a custom id. */
const MAX_ID = 100;

export type CooldownButton =
    | { kind: 'allow'; requestId: string }
    | { kind: 'deny'; requestId: string }
    | { kind: 'ask'; gameId: string }
    | QueueButton<'wait'> | QueueButton<'waitask'>;
interface QueueButton<K> { kind: K; tournamentId: string; globalGameId: string | null; gameName: string | null }

const SUCCESS = 3;
const SECONDARY = 2;
const PRIMARY = 1;

function row(...buttons: Array<{ style: number; label: string; id: string }>): MessageButtons {
    return [{ type: 1, components: buttons.map(b => ({ type: 2, style: b.style, label: b.label, custom_id: b.id })) }];
}

/** Under a request in the picks channel. */
export function decisionButtons(requestId: string): MessageButtons {
    return row(
        { style: SUCCESS, label: 'Allow once', id: `${PREFIX}:allow:${requestId}` },
        { style: SECONDARY, label: 'Deny', id: `${PREFIX}:deny:${requestId}` },
    );
}

/** Under the "your pick is on hold" message. */
export function askButton(gameId: string): MessageButtons {
    return row({ style: PRIMARY, label: 'Ask for an exception', id: `${PREFIX}:ask:${gameId}` });
}

/**
 * Under `/pick-game`'s answer about a table in cooldown. Null when the game
 * does not fit a button id (a very long name picked without its catalogue id).
 */
export function waitButtons(pick: { tournamentId: string; globalGameId: string | null; gameName: string }, canAsk: boolean): MessageButtons | null {
    const game = pick.globalGameId ? `g:${pick.globalGameId}` : `n:${pick.gameName}`;
    const id = (kind: string) => `${PREFIX}:${kind}:${pick.tournamentId}:${game}`;
    if (id('waitask').length > MAX_ID) return null;
    return row(
        { style: PRIMARY, label: 'Queue and wait', id: id('wait') },
        ...(canAsk ? [{ style: SECONDARY, label: 'Queue and ask for an exception', id: id('waitask') }] : []),
    );
}

/** What a pressed button means; null for any other button. */
export function parseCooldownButton(customId: string): CooldownButton | null {
    const [prefix, kind, first, by, ...rest] = customId.split(':');
    if (prefix !== PREFIX || !first) return null;
    if (kind === 'allow' || kind === 'deny') return { kind, requestId: first };
    if (kind === 'ask') return { kind, gameId: first };
    if (kind === 'wait' || kind === 'waitask') {
        const value = rest.join(':');
        if (!value || (by !== 'g' && by !== 'n')) return null;
        return { kind, tournamentId: first, globalGameId: by === 'g' ? value : null, gameName: by === 'n' ? value : null };
    }
    return null;
}
