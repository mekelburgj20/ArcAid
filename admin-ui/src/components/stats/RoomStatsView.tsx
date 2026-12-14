import RoomHistorySections from './RoomHistorySections';
import RoomRecordsSection from './RoomRecordsSection';

/**
 * The Stats page's "Room" tab (`?view=room`): the room as a whole, in sections
 * stacked top to bottom, records first (B31.4), then what it has played, picked
 * and rated (B7). Each loads by itself, so one never needs the other.
 */
export default function RoomStatsView({ roomId, slug }: { roomId: string; slug: string }) {
  return (
    <div className="grid gap-5" data-testid="room-stats">
      <RoomRecordsSection key={roomId} roomId={roomId} slug={slug} />
      <RoomHistorySections key={`${roomId}-history`} roomId={roomId} slug={slug} />
    </div>
  );
}
