import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import type { HealthItem } from '../lib/catalogueHealth';
import NeonCard from './NeonCard';
import RoomGameLinkChooser from './RoomGameLinkChooser';

/**
 * C23.4.8 - "Which game is this?" for a room's own admins: the room's games
 * whose name several catalogue games share. The room knows which one it plays;
 * the super admin should not have to guess.
 *
 * On Game States it is the whole chooser, already answered ones included, so a
 * wrong answer can be changed. On the Dashboard (`summary`) it is one line with
 * a link there, and only while something is unanswered. Nothing to ask, or a
 * failed read, shows nothing: the page around it stands on its own.
 */
export default function GamesToIdentify({ roomId, summary }: { roomId: string; summary?: { to: string } }) {
  const [lists, setLists] = useState<{ tied: HealthItem[]; linked: HealthItem[] } | null>(null);
  // Answering the last one must not take the "is now ..." line away with it.
  const [asked, setAsked] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ tied?: HealthItem[]; linked?: HealthItem[] }>(`/rooms/${roomId}/admin/games-to-identify`);
      if (!Array.isArray(r?.tied) || !Array.isArray(r?.linked)) return;
      setLists({ tied: r.tied, linked: r.linked });
      if (r.tied.length > 0) setAsked(true);
    } catch { /* keep what is shown */ }
  }, [roomId]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- the answer arrives after the fetch
  useEffect(() => { void load(); }, [load]);

  if (!lists) return null;
  const n = lists.tied.length;

  if (summary) {
    if (n === 0) return null;
    return (
      <NeonCard glowColor="amber" className="mb-6" title="Which game is this?">
        <p className="text-sm text-muted">
          {n === 1 ? 'One of your games shares its name' : `${n} of your games share a name`} with more than one game in
          the catalogue. New scores reach the Global Scoreboard once you say which game it is.{' '}
          <Link to={summary.to} className="text-neon-cyan hover:underline">Choose on Game States</Link>
        </p>
      </NeonCard>
    );
  }

  if (!asked && lists.linked.length === 0) return null;
  return (
    <NeonCard glowColor={n > 0 ? 'amber' : 'none'} className="mb-6" title="Which game is this?">
      <p className="text-sm text-muted mb-3">
        These games share a name with more than one game in the catalogue.
        {n > 0 && ' Pick the right one so new scores reach the Global Scoreboard.'}
      </p>
      <RoomGameLinkChooser tied={lists.tied} linked={lists.linked} onChanged={load} endpoint={`/rooms/${roomId}/admin/game-link`} />
    </NeonCard>
  );
}
