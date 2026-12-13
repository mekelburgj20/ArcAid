import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { parseServerDate } from '../lib/format';
import { catalogueTypeLabel } from '../lib/catalogueType';
import { getLegacyPlatformLabel } from '../lib/scoreProvenance';
import Panel from './parts/Panel';
import { ListRow, ListRows } from './parts/ListRow';

interface RoomProposal {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  type: string;
  platforms: string[];
  status: 'pending' | 'rejected';
  submitted_at: string | null;
}

const STATE = {
  pending: { text: 'Waiting for approval', className: 'border-neon-amber/40 bg-neon-amber/10 text-neon-amber' },
  rejected: { text: 'Turned down', className: 'border-neon-coral/40 bg-neon-coral/10 ink-danger' },
};

/**
 * C20.1 - the games this room proposed that are not in the catalogue: waiting
 * for approval, or turned down. An approved game is in the list below it, so
 * it leaves this one. Draws nothing for a room with none; `refresh` is any
 * value that changes when the list should be read again.
 */
export default function RoomProposals({ roomId, refresh }: { roomId: string; refresh: number }) {
  const [proposals, setProposals] = useState<RoomProposal[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api.get<{ proposals: RoomProposal[] }>(`/rooms/${roomId}/game_library/proposals`)
      .then(r => { if (live) { setProposals(r.proposals ?? []); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [roomId, refresh]);

  if (failed) {
    return <p className="text-sm ink-danger mb-4">Could not load the games this room proposed. Reload the page to try again.</p>;
  }
  if (proposals.length === 0) return null;

  return (
    <Panel title="Games this room proposed" className="mb-6">
      <p className="text-sm text-muted mb-3">
        An Arcaid admin checks each new game. Once approved it joins the library below.
      </p>
      <ListRows label="Games this room proposed">
        {proposals.map(p => {
          const sent = parseServerDate(p.submitted_at);
          return (
            <ListRow
              key={p.id}
              tile={p.name.trim().charAt(0).toUpperCase()}
              name={p.name}
              // A Set: an arcade game on Arcade says "Arcade" once.
              caption={[...new Set([
                catalogueTypeLabel(p.type),
                ...(p.manufacturer || p.year ? [[p.manufacturer, p.year].filter(Boolean).join(' ')] : []),
                ...p.platforms.map(x => getLegacyPlatformLabel(x)),
                ...(sent ? [`Sent ${sent.toLocaleDateString()}`] : []),
              ])].join(' · ')}
              below={
                <span className={`inline-block px-2 py-0.5 rounded border text-xs ${STATE[p.status].className}`}>
                  {STATE[p.status].text}
                </span>
              }
            />
          );
        })}
      </ListRows>
    </Panel>
  );
}
