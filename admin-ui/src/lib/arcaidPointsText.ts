/**
 * What Arcaid Points are, in the player's words (B32.2, plan 3.4). The ONE copy:
 * the Standings page and the Help page both print it through
 * `components/ArcaidPointsExplainer.tsx`. The formula itself is the server's
 * `src/utils/arcaidPoints.ts`; a change there changes these words too.
 */
export const ARCAID_POINTS_TITLE = 'How Arcaid Points work';

/** Each line: an optional lead in bold, then the text. */
export const ARCAID_POINTS_LINES: ReadonlyArray<{ lead?: string; text: string }> = [
  {
    text: 'Every table is worth up to 100 points. You earn the share of the field you finished level with or ahead of, counting yourself.',
  },
  {
    text: 'Tables with fewer than 10 players count as if they had 10. First place on a table only 3 people have played earns 30, not 100. Beating more people earns more.',
  },
  {
    text: 'Only your best score on each table counts. Tables are ranked separately by type, like the cards on the Global Scoreboard, so a VPX score never competes with a Pinball FX score.',
  },
  {
    text: 'Your total is your best 20 tables. Playing more tables finds your best 20; better scores raise them.',
  },
  { text: 'Tied scores share the same points.' },
  {
    text: 'A name with no Arcaid account behind it still takes its place on a table, but earns no points.',
  },
  {
    lead: 'All scores',
    text: 'counts every score on the Global Scoreboard.',
  },
  {
    lead: 'Witness only',
    text: "counts scores recorded by Arcaid Witness (Castcade on a PC, the Witness app on a cabinet) and scores pulled from AtGames tournaments. A score from a PC also has to arrive with its settings, and they have to pass: the table's own physics, factory adjustments (Free Play is fine), a known VPX build, and tilt and nudge inside the usual limits.",
  },
];
