import { useRef, useState } from 'react';
import { Megaphone } from 'lucide-react';
import { api } from '../lib/api';
import { ROOM_MESSAGE_MS } from '../hooks/useRoomMessage';
import { useToast } from './Toast';
import Button from './parts/Button';
import Dialog from './parts/Dialog';
import { TextArea } from './parts/Field';

/** The server's limit (`ROOM_MESSAGE_MAX` in src/api/schemas.ts). */
const MAX_LENGTH = 200;

/**
 * B2.2 - "Message the room": a host types a short message and it shows at once
 * on every page of the room that is open now. The dialog closes only when
 * somebody got it, so the words are not lost when nobody did.
 */
export default function RoomMessageButton({ roomId }: { roomId: string }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const send = async () => {
    setBusy(true);
    setError('');
    try {
      const { reached } = await api.post<{ reached: number }>(`/rooms/${roomId}/admin/room-message`, { message });
      if (reached === 0) {
        setError('No page of this room is open right now, so nobody saw it.');
        return;
      }
      setMessage('');
      setOpen(false);
      toast(`Your message is showing on ${reached} open page${reached === 1 ? '' : 's'}.`, 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The message was not sent. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" onClick={() => { setError(''); setOpen(true); }}>
        <Megaphone size={14} aria-hidden="true" /> Message the room
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        label="Live message"
        title="Message the room"
        sheet
        initialFocusRef={inputRef}
        footer={(
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={send} disabled={busy || !message.trim()}>{busy ? 'Sending...' : 'Send now'}</Button>
          </>
        )}
      >
        <TextArea
          ref={inputRef}
          id="room-message-input"
          label="Message"
          maxLength={MAX_LENGTH}
          value={message}
          onChange={e => { setMessage(e.target.value); setError(''); }}
          placeholder="Finals start in 10 minutes at the Medieval Madness machine."
          hint={`${message.length} of ${MAX_LENGTH} characters`}
          error={error || undefined}
        />
        <p className="text-sm text-muted mt-3">
          Shows for {ROOM_MESSAGE_MS / 1000} seconds to everyone who has this room open right now: the scoreboard, the kiosk,
          the Lobby and the other room pages. It is not posted to Discord, and people who open a page later do not see it.
        </p>
      </Dialog>
    </>
  );
}
