import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { sameNameNotes, type SameNameGame } from '../lib/sameName';

/**
 * C20.2.2 - says a game's name is used by another game too. Shown where a
 * super admin approves, edits or keeps one; it never stops them. Renders
 * nothing when the name is the game's own.
 */
export default function SameNameNote({ game, others, className = '' }: {
  game: { name: string; type: string };
  others: SameNameGame[] | null | undefined;
  className?: string;
}) {
  const notes = sameNameNotes(game, others ?? []);
  if (notes.length === 0) return null;
  return (
    <div className={`border-l-2 border-neon-amber pl-2.5 text-sm text-primary break-words ${className}`.trim()} data-testid="same-name-note">
      {notes.map(n => <p key={n} className="m-0">{n}</p>)}
    </div>
  );
}

/** The same note for a game that did not come with its namesakes, or a name being typed. */
export function SameNameCheck({ id, name, type, className }: { id: string; name: string; type: string; className?: string }) {
  const [found, setFound] = useState<{ key: string; games: SameNameGame[] } | null>(null);
  const key = `${type}|${name.trim()}`;
  useEffect(() => {
    if (!name.trim()) return;
    let live = true;
    const t = setTimeout(() => {
      api.get<{ games: SameNameGame[] }>(`/admin/catalogue/same-name?name=${encodeURIComponent(name.trim())}&type=${encodeURIComponent(type)}&except=${encodeURIComponent(id)}`)
        .then(res => { if (live) setFound({ key: `${type}|${name.trim()}`, games: res.games }); })
        .catch(() => { /* a note only; the page works without it */ });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [id, name, type]);
  return <SameNameNote game={{ name, type }} others={found?.key === key ? found.games : null} className={className} />;
}
