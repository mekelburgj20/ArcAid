/** The leave-room confirm, the same words in a room's user menu and on the landing page. */
export function leaveRoomConfirm(roomName: string) {
  return {
    title: `Leave ${roomName}?`,
    message: 'Leaving takes this room off Your rooms and the room switcher; your scores stay on its boards. You can join again any time.',
    confirmLabel: 'Leave room',
    tone: 'pink' as const,
  };
}
