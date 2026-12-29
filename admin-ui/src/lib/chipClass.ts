/** A toggle or choice in a wrapping row (a filter, a tag, a page number): 36 px tall, 44 px for a finger. */
export const chipClass = (on = false) =>
  `part-focus min-h-9 cursor-pointer rounded border px-3 py-1 text-[13px] transition-colors pointer-coarse:min-h-11 disabled:cursor-not-allowed disabled:opacity-50 ${
    on ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border bg-raised text-muted hover:text-primary'
  }`;
