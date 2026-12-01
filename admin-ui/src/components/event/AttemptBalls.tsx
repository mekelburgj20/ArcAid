/** Past this many the balls would crowd the row, so the words stand alone. */
const MAX_BALLS = 10;

/**
 * B36 — attempts left as pinballs: a chrome ball for each one left, an empty
 * ring for each one used, and always the words beside them. The balls are
 * decoration (`aria-hidden`); "2 of 5 left" is what is read out.
 */
export default function AttemptBalls({ left, limit, title, testId }: {
    left: number;
    limit: number;
    title?: string;
    testId?: string;
}) {
    return (
        <span className="ev-balls" title={title} data-testid={testId}>
            {limit <= MAX_BALLS && (
                <span className="ev-balls__tray" aria-hidden="true">
                    {Array.from({ length: limit }, (_, i) => (
                        <span key={i} className={i < left ? 'ev-ball' : 'ev-ball ev-ball--used'} />
                    ))}
                </span>
            )}
            <span className={left === 0 ? 'text-muted' : 'text-primary'}>{left} of {limit} left</span>
        </span>
    );
}
