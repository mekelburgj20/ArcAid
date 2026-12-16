/** A bot message's content limit (Nitro does not apply to bots). */
export const DISCORD_MESSAGE_MAX = 2000;

/**
 * Text as messages of at most `max` characters, broken only between lines, so
 * nothing is ever cut short (A54: a long `/view-queue` went over the limit and
 * Discord refused the whole reply).
 *
 * A message that starts in the middle of a group repeats that group's heading
 * on top: `headingFor(i)` answers the heading line that line `i` sits under, or
 * null. A single line longer than `max` is wrapped at a space (never ellipsized;
 * a run with no space at all is broken at the limit). Blank lines at the edges
 * of a message are dropped.
 */
export function splitForDiscord(
    text: string,
    max: number = DISCORD_MESSAGE_MAX,
    headingFor: (index: number) => string | null = () => null,
): string[] {
    if (text.length <= max) return [text];
    const lines = text.split('\n');
    const messages: string[] = [];
    let current: string[] = [];
    let length = -1; // the joined length of `current` (no lines = -1, so the first adds its own)

    const flush = () => {
        while (current.length > 0 && current[current.length - 1]!.trim() === '') current.pop();
        if (current.length > 0) messages.push(current.join('\n'));
        current = [];
        length = -1;
    };
    const push = (line: string) => {
        current.push(line);
        length += line.length + 1;
    };

    lines.forEach((line, i) => {
        for (const piece of wrapLine(line, max)) {
            if (current.length > 0 && length + 1 + piece.length > max) flush();
            if (current.length === 0) {
                if (piece.trim() === '') continue;
                const heading = messages.length > 0 ? headingFor(i) : null;
                const repeated = `${heading} (continued)`;
                if (heading && heading !== piece && repeated.length + 1 + piece.length <= max) push(repeated);
            }
            push(piece);
        }
    });
    flush();
    return messages;
}

/** One line as pieces of at most `max` characters, broken at the last space that fits. */
function wrapLine(line: string, max: number): string[] {
    const pieces: string[] = [];
    let rest = line;
    while (rest.length > max) {
        const space = rest.lastIndexOf(' ', max);
        const cut = space > 0 ? space : max;
        pieces.push(rest.slice(0, cut));
        rest = rest.slice(space > 0 ? cut + 1 : cut);
    }
    pieces.push(rest);
    return pieces;
}
