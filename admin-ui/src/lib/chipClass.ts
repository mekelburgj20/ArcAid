/** A toggle or choice in a wrapping row (a filter, a tag, a page number): 36 px tall, 44 px for a finger. */
export const chipClass = (on = false) =>
  `part-focus min-h-9 cursor-pointer rounded border px-3 py-1 text-[13px] transition-colors pointer-coarse:min-h-11 disabled:cursor-not-allowed disabled:opacity-50 ${
    on ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border bg-raised text-muted hover:text-primary'
  }`;

/** A whole answer to press in a list of answers ("Merge into Domino"): the full width, its words on the left. */
export const answerClass =
  'part-focus block w-full min-h-9 cursor-pointer rounded border border-border bg-surface px-3 py-2 text-left text-[13px] text-muted transition-colors wrap-anywhere hover:border-neon-cyan pointer-coarse:min-h-11 disabled:cursor-not-allowed disabled:opacity-50';

/** A line of text that is a button (Find another game, Already linked): a finger gets 44 px. */
export const textButtonClass =
  'part-focus inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded border-0 bg-transparent p-0 text-left text-[13px] text-neon-cyan hover:underline pointer-coarse:min-h-11';
