import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { Medal } from 'lucide-react';
import PlayerNameLink from '../PlayerNameLink';
import { PlayerAvatar } from '../ScoreboardComponents';
import { playerName } from '../../lib/playerName';
import FitRowName from '../scoreboard/FitRowName';
import { ARCADE_RANK_TINTS } from '../scoreboard/arcadeNeon';
import { useCoverFraming } from '../scoreboard/useCoverFraming';
import { WitnessBadge, NOT_COUNTED_LABEL, NOT_COUNTED_TITLE } from '../WitnessBadge';
import { attemptsLeft, offBoardAttempts } from '../../lib/attemptsLeft';
import { formatScore, scoreTitle } from '../../lib/format';
import AttemptBalls from './AttemptBalls';
import { roundCardImages, type EventRoundBoard, type EventScoreRow } from './eventRound';

/**
 * B36 (owner 2026-12-01) — one round of an event, drawn as a much larger
 * version of its score card: the card's own background art (style, framing and
 * all) fills the whole round under the card's dark layer, a clear window of it
 * carries the tag, title and clock, and the places below wear the card's gold,
 * silver and bronze. The frame is Arcaid's double neon edge and lit top rail
 * (`.ev-card` in index.css); attempts are chrome pinballs (`AttemptBalls`).
 *
 * Text sits on art under a fixed dark layer, so the root is a dark-token
 * island (`sb-theme-scope sb-on-art`), as every art-filled card must be.
 *
 * The art is decoration: a round with none (a Throwdown) is the same card on
 * the kit's dark ground.
 */

const STATUS: Record<string, { label: string; tone: string }> = {
    ACTIVE: { label: 'Live', tone: 'live' },
    SCHEDULED: { label: 'Not started', tone: 'soon' },
};

interface Props {
    round: EventRoundBoard;
    /** The tournament's tag, as on the score card's chip. */
    tag?: string | null;
    /** Show "Round N" and its state (an event with more than one round; with one, the page's own title says it). */
    showRoundNo: boolean;
    /** The running clock for this round, e.g. "19:08:07 left". */
    clock?: string | null;
    /** The event's attempt limit and this round's counts, when it has one. */
    attempts?: { limit: number; used: Record<string, number>; labels: Record<string, string> } | null;
    /** Absent on a Throwdown, which has no room: no player or game links. */
    roomSlug?: string | null;
    viewerId?: string | null;
}

export default function EventRoundCard({ round, tag, showRoundNo, clock, attempts, roomSlug, viewerId }: Props) {
    const { bgImage, headerImage } = roundCardImages(round.art);
    const { ref: fillRef, data: fillData, style: fillStyle } = useCoverFraming(bgImage, round.art);
    const status = STATUS[round.status] ?? { label: 'Finished', tone: 'done' };
    const title = round.art?.displayName || round.gameName;
    const notCounted = round.notCounted ?? [];
    const ranked = new Set(round.scores.map(s => s.identity_key));
    const used = attempts?.used ?? {};
    const noScore = attempts
        ? offBoardAttempts(attempts.limit, used, attempts.labels, new Set([...ranked, ...notCounted.map(r => r.identity_key)]))
        : [];

    const balls = (playerId: string) => (attempts && used[playerId] != null
        ? (
            <AttemptBalls
                left={attemptsLeft(attempts.limit, used[playerId])} limit={attempts.limit}
                title={`${attemptsLeft(attempts.limit, used[playerId])} of ${attempts.limit} attempts left on ${title}`}
                testId="event-attempts-left"
            />
        )
        : null);

    const playerLabel = (row: Omit<EventScoreRow, 'rank'>) => (roomSlug
        ? (
            <PlayerNameLink
                slug={roomSlug} entry={row}
                className="text-primary no-underline transition-colors hover:text-neon-cyan"
            />
        )
        : <span className="text-primary">{playerName(row)}</span>);

    return (
        <article className="ev-card sb-theme-scope sb-on-art" data-tone={status.tone} data-testid="event-round-card">
            {bgImage && (
                <div className="ev-card__art" aria-hidden="true" data-testid="event-round-art">
                    <div
                        ref={fillRef}
                        {...fillData}
                        className="absolute inset-0"
                        style={{ backgroundImage: `url("${bgImage.replace(/"/g, '%22')}")`, ...fillStyle }}
                    />
                </div>
            )}
            <div className="ev-card__shade" aria-hidden="true" />
            <span className="ev-card__rail" aria-hidden="true" />

            <header className={`ev-card__marquee${bgImage ? '' : ' ev-card__marquee--plain'}`}>
                {bgImage && <img src={bgImage} alt="" decoding="async" className="ev-card__window" />}
                {bgImage && <div className="ev-card__window-shade" aria-hidden="true" />}
                {headerImage && <img src={headerImage} alt="" decoding="async" className="ev-card__logo" />}
                <div className="ev-card__heading">
                    <div className="flex flex-wrap items-center justify-center gap-2">
                        {tag && <span className="ev-card__chip">{tag}</span>}
                        {showRoundNo && <span className="ev-card__chip">Round {round.roundNo}</span>}
                        {showRoundNo && <span className="ev-card__chip ev-card__chip--status">{status.label}</span>}
                    </div>
                    <h2 className="ev-card__title sb-art-text">{title}</h2>
                </div>
                {(clock || attempts) && (
                    <div className="ev-card__meta sb-art-text">
                        {clock ? <span className="ev-card__clock">{clock}</span> : <span />}
                        {attempts && (
                            <span data-testid="event-attempts-limit">
                                {attempts.limit} attempt{attempts.limit === 1 ? '' : 's'} per player
                            </span>
                        )}
                    </div>
                )}
            </header>

            <div className="ev-card__body">
                {round.scores.length === 0 ? (
                    <p className="ev-card__empty sb-art-text">
                        {round.status === 'SCHEDULED' ? 'This round has not started yet.'
                            : round.status === 'ACTIVE' ? 'No scores yet. First place is open.'
                                : 'No scores in this round.'}
                    </p>
                ) : (
                    <ol className="ev-card__rows">
                        {round.scores.map(row => {
                            const tint = ARCADE_RANK_TINTS[row.rank];
                            const mine = !!viewerId && row.identity_key === viewerId;
                            return (
                                <li
                                    key={row.identity_key}
                                    data-testid="event-score-row"
                                    data-rank={row.rank <= 3 ? row.rank : undefined}
                                    /* A score from someone who never checked in stays visible, but
                                       is greyed so it reads as out of competition. */
                                    className={`ev-row${row.participant ? '' : ' opacity-45'}`}
                                    style={{
                                        '--ev-row-tint': mine ? 'var(--sb-row-you-bg)' : tint?.bg,
                                        borderColor: mine ? 'var(--sb-row-you-border)' : tint?.border,
                                    } as CSSProperties}
                                >
                                    <span className="ev-row__rank">
                                        {tint
                                            ? <Medal className={`ev-row__medal ${tint.medal}`} aria-label={tint.label} />
                                            : <span className="sb-art-text text-muted">#{row.rank}</span>}
                                    </span>
                                    <span className="ev-row__avatar">
                                        <PlayerAvatar
                                            username={playerName(row)} discordUserId={row.discord_user_id}
                                            avatarHash={row.avatar_hash} avatarUrl={row.avatar_url} size={40}
                                        />
                                    </span>
                                    <span className="ev-row__name sb-art-text">
                                        <FitRowName origin="left" className="min-w-0">{playerLabel(row)}</FitRowName>
                                        {!row.participant && <span className="block text-xs text-muted">(not checked in)</span>}
                                    </span>
                                    {/* One line under the name on a narrow card, two columns on a
                                        wide one. A42 (v2.239.0): no time since the round opened here;
                                        round timing is the runner's, in Room Admin -> Activity. */}
                                    <span className="ev-row__extra sb-art-text">
                                        <span className="ev-row__attempts">{balls(row.identity_key)}</span>
                                        <span className="ev-row__marks">
                                            {row.flagged && (
                                                <span className="text-neon-amber" title="Posted unusually soon after the round opened">⚡</span>
                                            )}
                                            <WitnessBadge witness={row.witness} />
                                        </span>
                                    </span>
                                    <span
                                        className={`ev-row__score sb-art-text ${row.rank === 1 ? 'text-neon-amber' : mine ? 'text-neon-cyan' : 'text-primary'}`}
                                        title={scoreTitle(row.score)}
                                    >
                                        {formatScore(row.score)}
                                    </span>
                                </li>
                            );
                        })}
                    </ol>
                )}

                {/* W20 — prevent mode: shown so the player sees WHY a score is
                    missing, never ranked. */}
                {notCounted.length > 0 && (
                    <ul className="ev-card__aside" data-testid="not-counted">
                        {notCounted.map(row => (
                            <li key={`nc-${row.identity_key}`} className="ev-aside-row" title={NOT_COUNTED_TITLE}>
                                <span className="min-w-0 break-words text-primary">{playerName(row)}</span>
                                {!ranked.has(row.identity_key) && balls(row.identity_key)}
                                <span className="text-neon-amber">{NOT_COUNTED_LABEL}</span>
                                <span className="ml-auto font-mono text-muted line-through" title={scoreTitle(row.score)}>
                                    {formatScore(row.score)}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}

                {/* B35 — in the event but not on the board: attempts used with no
                    score, or Start attempts pressed and none used yet. */}
                {attempts && noScore.length > 0 && (
                    <section className="ev-card__aside" data-testid="event-attempts-no-score">
                        <h3 className="mb-2 text-sm font-semibold text-muted">No score yet</h3>
                        <ul className="flex flex-wrap gap-x-6 gap-y-2">
                            {noScore.map(p => (
                                <li key={p.id} className="flex flex-wrap items-center gap-x-2" data-testid="event-attempts-no-score-player">
                                    <span className="text-primary">{p.label}</span>{' '}
                                    <AttemptBalls left={p.left} limit={attempts.limit} />
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
            </div>

            <footer className="ev-card__foot">
                {roomSlug && round.status !== 'SCHEDULED'
                    ? (
                        <Link
                            to={`/${roomSlug}/games/${encodeURIComponent(round.gameName)}`}
                            className="font-medium text-neon-cyan no-underline transition-colors hover:brightness-(--sb-chip-hover)"
                        >
                            Full Leaderboard &rarr;
                        </Link>
                    )
                    : <span />}
                <span className="text-muted">{round.scores.length} player{round.scores.length === 1 ? '' : 's'}</span>
            </footer>
        </article>
    );
}
