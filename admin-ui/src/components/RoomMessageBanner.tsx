import { useEffect, useState } from 'react';
import { Emblem } from './ToastProvider';
import { ROOM_MESSAGE_LABEL, ROOM_MESSAGE_MS, useRoomMessage } from '../hooks/useRoomMessage';

/**
 * B2.2 - a host's live message on the kiosk: the Arcaid toast at TV size
 * (`.room-message` in index.css). Nobody can tap a TV, so it only ever goes by
 * itself; a newer message takes the place of the one showing.
 */
export default function RoomMessageBanner({ roomId }: { roomId: string }) {
  // An object, so the same words sent twice start the clock again.
  const [shown, setShown] = useState<{ message: string } | null>(null);
  useRoomMessage(roomId, message => setShown({ message }));

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), ROOM_MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  if (!shown) return null;
  return (
    <div className="room-message" data-testid="room-message">
      <div className="arc-toast arc-toast--ice" role="status">
        <Emblem />
        <div className="arc-toast__body">
          <p className="arc-toast__label">{ROOM_MESSAGE_LABEL}</p>
          <p className="arc-toast__msg">{shown.message}</p>
        </div>
      </div>
    </div>
  );
}
