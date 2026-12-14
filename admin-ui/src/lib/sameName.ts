import { isCatalogueType, catalogueTypeLabel, type CatalogueType } from './catalogueType';

/** Another approved game of the same name (`CatalogueSameNameService`). */
export interface SameNameGame {
  id: string;
  name: string;
  type: string;
  manufacturer: string | null;
  year: number | null;
}

const A_TYPE: Record<CatalogueType, string> = { pinball: 'a pinball table', arcade: 'an arcade game', video_game: 'a video game' };
const ANOTHER: Record<CatalogueType, string> = { pinball: 'Another pinball table', arcade: 'Another arcade game', video_game: 'Another video game' };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const joined = (parts: string[]) => parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '';

/**
 * C20.2.2: what a super admin is told about a game's namesakes, one sentence
 * per line: `Arcade "Galaga" also exists as a pinball table (Midway 1990).` A
 * note, never a reason to refuse: pinball and arcade games of one name are
 * different games.
 */
export function sameNameNotes(game: { name: string; type: string }, others: SameNameGame[]): string[] {
  const describe = (g: SameNameGame) => {
    const facts = [g.manufacturer, g.year].filter(Boolean).join(' ');
    return `${isCatalogueType(g.type) ? A_TYPE[g.type] : g.type}${same(g.name, game.name) ? '' : ` called "${g.name}"`}${facts ? ` (${facts})` : ''}`;
  };
  const elsewhere = others.filter(g => g.type !== game.type);
  const alike = others.filter(g => g.type === game.type);
  return [
    ...(elsewhere.length > 0
      ? [`${catalogueTypeLabel(game.type)} "${game.name.trim()}" also exists as ${joined(elsewhere.map(describe))}.`] : []),
    ...alike.map(g => {
      const facts = [g.manufacturer, g.year].filter(Boolean).join(' ');
      return `${isCatalogueType(g.type) ? ANOTHER[g.type] : 'Another game'} is called "${g.name}"${facts ? `: ${facts}` : ''}.`;
    }),
  ];
}
