import { useEffect, useRef } from 'react';
import { getSocket } from '../lib/websocket';

/** The heading a host's message wears, and how long it stays, on every screen. */
export const ROOM_MESSAGE_LABEL = 'From the room';
export const ROOM_MESSAGE_MS = 20_000;

/**
 * B2.2 - the live messages a room admin sends to the pages of `roomId` that
 * are open now. Its own channel (`join:messages`), joined once per page: the
 * board pages leave `room:<id>` when they unmount. The server decides who may
 * join (an approval room's members only). Nothing is replayed after a gap.
 */
export function useRoomMessage(roomId: string, onMessage: (message: string) => void) {
  const handler = useRef(onMessage);
  useEffect(() => { handler.current = onMessage; });

  useEffect(() => {
    const socket = getSocket();
    const join = () => socket.emit('join:messages', roomId);
    const receive = (data?: { roomId?: string; message?: string }) => {
      if (data?.roomId === roomId && data.message) handler.current(data.message);
    };
    join();
    // Channel membership is per connection, so a reconnect has to join again.
    socket.on('connect', join);
    socket.on('room:message', receive);
    return () => {
      socket.emit('leave:messages', roomId);
      socket.off('connect', join);
      socket.off('room:message', receive);
    };
  }, [roomId]);
}
