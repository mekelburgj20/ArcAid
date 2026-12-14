import { pickTimeLeft } from './pickTime';
import { isWaiting, type DispositionKind, type PendingPick, type QueuedGame } from './types';

/** The tournament rail's words (A51.3): each card's chips and lines, kept pure so they are tested in one place. */

export interface RailChip { text: string; tone?: 'turn' | 'cyan' | 'amber' }
export interface RailLine { text: string; tone?: 'strong' | 'turn' | 'faint' }
export interface RailItem { id: string; name: string; chips: RailChip[]; lines: RailLine[] }

export const DISPOSITION_LABEL: Record<DispositionKind, string> = {
  forfeit: 'Forfeit to runner-up',
  auto: 'Roll the dice',
  nominate: 'Give my pick away',
};

/** The rail rotation time: "Tue 8:00 PM". */
export function rotationText(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/**
 * Each card's chips and lines. Pure, so the rail's words are tested in one
 * place. A guest sees only what is public: poll tournaments and the clock.
 */
export function buildRailItems(input: {
  tournaments: Array<{ id: string; name: string }>;
  signedIn: boolean;
  pendingPicks: PendingPick[];
  queuedGames: QueuedGame[];
  /** Queued-row ids `/pick-alerts` calls ineligible (the head of a queue, on cooldown). */
  ineligibleGameIds: Set<string>;
  pollIds: Set<string>;
  /** Paused tournaments on the rail (only ones the viewer has games queued in). */
  pausedIds?: Set<string>;
  nextRotation: Map<string, string | null | undefined>;
  /** The selected tournament's next-win choice (only that one is loaded). */
  disposition: { tournamentId: string; kind: DispositionKind } | null;
  now: number;
}): RailItem[] {
  return input.tournaments.map(t => {
    const chips: RailChip[] = [];
    const lines: RailLine[] = [];
    const poll = input.pollIds.has(t.id);
    // A pause, never "closed": its queue is still the viewer's to manage.
    const paused = !!input.pausedIds?.has(t.id);
    if (paused) chips.push({ text: 'Paused', tone: 'amber' });
    if (input.signedIn) {
      const turns = input.pendingPicks.filter(p => p.tournament_id === t.id);
      if (turns.length > 0) {
        chips.push({ text: 'Your turn to pick', tone: 'turn' });
        const won = turns.map(p => p.won_game_name).filter((n): n is string => !!n);
        const left = pickTimeLeft(turns[0]!.pick_deadline, input.now);
        const words = [won.length ? `You won ${won.join(' and ')}` : null, left].filter(Boolean).join(' · ');
        if (words) lines.push({ text: words, tone: 'turn' });
      }
      const queue = input.queuedGames.filter(g => g.tournament_id === t.id);
      if (poll) {
        chips.push({ text: 'Picked by poll' });
        lines.push({ text: 'Vote in the Lobby' });
      } else if (queue.length > 0) {
        // What plays next: the first pick that is not waiting for its cooldown (A6).
        const waiting = queue.filter(isWaiting).length;
        const head = queue.find(q => !isWaiting(q)) ?? queue[0]!;
        if (isWaiting(head)) chips.push({ text: 'Next pick on hold', tone: 'amber' });
        else if (waiting > 0) chips.push({ text: `${waiting} on hold`, tone: 'amber' });
        else if (input.ineligibleGameIds.has(head.id)) chips.push({ text: 'Next pick on cooldown', tone: 'amber' });
        chips.push({ text: `${queue.length} queued`, tone: 'cyan' });
        lines.push({ text: `Next: ${head.game_name}`, tone: 'strong' });
      } else if (turns.length === 0) {
        chips.push({ text: 'Nothing queued', tone: 'cyan' });
      }
      if (!poll && input.disposition?.tournamentId === t.id) {
        lines.push({ text: `If you win: ${DISPOSITION_LABEL[input.disposition.kind]}` });
      }
    } else if (poll) {
      chips.push({ text: 'Picked by poll' });
    }
    const rotates = paused ? null : rotationText(input.nextRotation.get(t.id));
    if (rotates) lines.push({ text: `Next rotation ${rotates}`, tone: 'faint' });
    return { id: t.id, name: t.name, chips, lines };
  });
}
