import { useToast } from './Toast';
import { ROOM_MESSAGE_LABEL, ROOM_MESSAGE_MS, useRoomMessage } from '../hooks/useRoomMessage';

/** B2.2 - a host's live message as the Arcaid toast, on a player's room page. */
export default function RoomMessageToast({ roomId }: { roomId: string }) {
  const { toast } = useToast();
  useRoomMessage(roomId, message => toast(message, 'info', { label: ROOM_MESSAGE_LABEL, durationMs: ROOM_MESSAGE_MS }));
  return null;
}
