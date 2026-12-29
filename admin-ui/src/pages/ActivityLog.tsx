import { useRoom } from '../contexts/RoomContext';
import ActivityTimeline from '../components/ActivityTimeline';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';

/**
 * Room Admin -> Activity (G14, v2.227.0, ADR 0037): this room's activity log -
 * scores (landed, corrected, deleted, refused), Witness / Castcade plays and
 * device activity routed here, admin actions, bot problems and tournament
 * lifecycle - filterable, shareable by URL, exportable as CSV.
 */
export default function ActivityLog() {
  const room = useRoom();
  return (
    <PageShell width="admin">
      <PageTitle
        title="Activity Log"
        sub={'Everything that happened in this room over the last 90 days. To answer "why didn\'t a score post?", pick the player and turn on Problems only.'}
      />
      <div className="mt-6"><ActivityTimeline mode="room" roomId={room.roomId} /></div>
    </PageShell>
  );
}
