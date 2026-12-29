import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import StatTiles from '../components/parts/StatTiles';
import { ButtonLink } from '../components/parts/Button';
import { SkeletonRows } from '../components/parts/Skeleton';

interface Room {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_public: boolean;
  suspended_at?: string | null;
}

export default function SuperAdminDashboard() {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api.get<Room[]>('/admin/rooms')
      .then(setRooms)
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, []);

  const listed = rooms.filter(r => r.is_public).length;
  return (
    <PageShell width="admin">
      <PageTitle title="Super Admin" sub="Every game room on Arcaid." actions={<ButtonLink to="/admin/rooms" size="sm">Manage rooms</ButtonLink>} />
      <div className="mt-6 grid gap-5">
        {loading ? (
          <Panel title="Game rooms"><SkeletonRows count={4} label="Loading rooms" /></Panel>
        ) : failed ? (
          <Panel title="Game rooms"><p className="text-sm ink-danger" role="alert">Could not load the rooms. Reload the page to try again.</p></Panel>
        ) : (<>
          <Panel title="Overview">
            <StatTiles tiles={[
              { label: 'Game rooms', value: rooms.length },
              { label: 'Public', value: listed },
              { label: 'Unlisted', value: rooms.length - listed },
            ]} />
          </Panel>
          <Panel title="Game rooms">
            {rooms.length === 0 ? (
              <p className="text-sm text-muted">No game rooms yet. Press Manage rooms to create the first one.</p>
            ) : (
              <ul className="m-0 grid list-none gap-2 p-0 2xl:grid-cols-2" aria-label="Game rooms">
                {rooms.map(room => (
                  <li key={room.id} className="min-w-0 rounded bg-raised/60 px-3 py-3">
                    <p className="text-sm font-semibold text-primary wrap-anywhere">{room.name}</p>
                    <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                      /{room.slug} · {room.is_public ? 'Public' : 'Unlisted'}
                      {room.suspended_at && <span className="ink-danger"> · Suspended</span>}
                    </p>
                    {room.description && <p className="mt-1 text-[13px] text-muted wrap-anywhere">{room.description}</p>}
                    <div role="group" aria-label={`Actions for ${room.name}`} className="mt-3 flex flex-wrap gap-2">
                      <ButtonLink variant="secondary" size="xs" to={`/${room.slug}/admin/dashboard`}>Open admin</ButtonLink>
                      <ButtonLink variant="secondary" size="xs" to={`/${room.slug}/admin/activity`}>Activity</ButtonLink>
                      <ButtonLink variant="secondary" size="xs" to={`/${room.slug}/`}>View scoreboard</ButtonLink>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>)}
      </div>
    </PageShell>
  );
}
