import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import KioskScoreboard from '../../pages/KioskScoreboard';
import PublicLayout from '../PublicLayout';
import RoomMessageBanner from '../RoomMessageBanner';
import RoomMessageButton from '../RoomMessageButton';
import { ToastProvider } from '../ToastProvider';
import { ThemeProvider } from '../ThemeProvider';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { invalidatePortal } from '../../lib/portal';
import { ROOM_MESSAGE_MS } from '../../hooks/useRoomMessage';
import { stubResizeObserver } from '../../test/stubResizeObserver';

stubResizeObserver();

/**
 * B2.2 - a host's live message: every public room page shows it (the layout's
 * toast), the kiosk shows it big and lets it go by itself, and the admin's
 * dialog sends it. The server half is `room-message.test.ts`.
 */

const { handlers, emit } = vi.hoisted(() => ({
  handlers: {} as Record<string, ((data?: unknown) => void)[]>,
  emit: vi.fn(),
}));
vi.mock('../../lib/websocket', () => ({
  getSocket: () => ({
    emit,
    on: (event: string, fn: (data?: unknown) => void) => { (handlers[event] ||= []).push(fn); },
    off: (event: string, fn: (data?: unknown) => void) => { handlers[event] = (handlers[event] || []).filter(h => h !== fn); },
  }),
}));

let portal: Record<string, unknown>;
let posted: { status: number; body: unknown };
const fetchMock = vi.fn((url: string, init?: RequestInit) => {
  const answer = (body: unknown, status = 200) =>
    Promise.resolve({ ok: status < 400, status, headers: new Headers(), json: () => Promise.resolve(body) });
  if (init?.method === 'POST' && url.includes('/admin/room-message')) return answer(posted.body, posted.status);
  if (url.startsWith('/api/portal')) return answer(portal);
  if (url.includes('/scoreboard-config')) return answer({ SCOREBOARD_STYLE: 'banner' });
  return answer([]);
});

const say = (message: string, roomId = 'room-1') =>
  act(() => { handlers['room:message'].forEach(fn => fn({ roomId, message })); });

beforeEach(() => {
  for (const k of Object.keys(handlers)) delete handlers[k];
  emit.mockClear();
  fetchMock.mockClear();
  localStorage.clear();
  invalidatePortal('test-room');
  posted = { status: 200, body: { reached: 3 } };
  portal = { id: 'room-1', roomId: 'room-1', slug: 'test-room', name: 'Test Room', join_policy: 'open' };
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
});
afterEach(() => vi.useRealTimers());

const renderRoomPage = () => render(
  <MemoryRouter initialEntries={['/test-room/picks']}>
    <ToastProvider>
      <ThemeProvider>
        <ViewerAuthProvider>
          <Routes>
            <Route path="/:slug" element={<PublicLayout />}><Route path="picks" element={<p>the page</p>} /></Route>
          </Routes>
        </ViewerAuthProvider>
      </ThemeProvider>
    </ToastProvider>
  </MemoryRouter>,
);

describe('on a public room page', () => {
  it('shows the message as a toast, as plain text, under its own heading', async () => {
    renderRoomPage();
    await waitFor(() => expect(handlers['room:message']?.length).toBe(1));
    expect(emit).toHaveBeenCalledWith('join:messages', 'room-1');

    say('Finals <img src=x onerror=alert(1)> soon');
    const words = await screen.findByText('Finals <img src=x onerror=alert(1)> soon');
    const toast = words.closest('.arc-toast') as HTMLElement;
    expect(within(toast).getByText('From the room')).toBeInTheDocument();
    expect(toast.querySelector('img')).toBeNull();
    expect(toast.querySelector<HTMLElement>('.arc-toast__run')!.style.getPropertyValue('--arc-toast-ms')).toBe(`${ROOM_MESSAGE_MS}ms`);
  });

  it('joins again after a reconnect, and ignores another room\'s message', async () => {
    renderRoomPage();
    await waitFor(() => expect(handlers['room:message']?.length).toBe(1));
    emit.mockClear();
    act(() => { handlers.connect.forEach(fn => fn()); });
    expect(emit).toHaveBeenCalledWith('join:messages', 'room-1');
    say('not for here', 'room-2');
    say('for here');
    expect(await screen.findByText('for here')).toBeInTheDocument();
    expect(screen.queryByText('not for here')).toBeNull();
  });

  it('does not listen while a members-only room still keeps the viewer out', async () => {
    portal = { ...portal, join_policy: 'approval', viewer_status: 'none' };
    renderRoomPage();
    expect(await screen.findByText('This room requires approval to join')).toBeInTheDocument();
    expect(emit).not.toHaveBeenCalledWith('join:messages', expect.anything());
  });
});

describe('on the kiosk', () => {
  it('the kiosk page shows the message', async () => {
    render(
      <MemoryRouter initialEntries={['/test-room/kiosk']}>
        <Routes><Route path="/:slug/kiosk" element={<KioskScoreboard />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(handlers['room:message']?.length).toBe(1));
    say('Finals start in 10 minutes');
    expect(screen.getByTestId('room-message')).toHaveTextContent('From the roomFinals start in 10 minutes');
  });

  it('goes by itself after 20 seconds; a newer message takes its place with a full clock', () => {
    vi.useFakeTimers();
    render(<RoomMessageBanner roomId="room-1" />);
    say('<b>first</b>');
    expect(screen.getByText('<b>first</b>')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();

    act(() => { vi.advanceTimersByTime(ROOM_MESSAGE_MS - 1000); });
    say('second');
    expect(screen.queryByText('<b>first</b>')).toBeNull();
    act(() => { vi.advanceTimersByTime(ROOM_MESSAGE_MS - 1000); });
    expect(screen.getByText('second')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByTestId('room-message')).toBeNull();
  });
});

describe('the admin\'s dialog', () => {
  const openDialog = () => {
    render(<MemoryRouter><ToastProvider><RoomMessageButton roomId="room-1" /></ToastProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Message the room' }));
    return screen.getByRole('textbox', { name: 'Message' });
  };
  const sendNow = () => screen.getByRole('button', { name: 'Send now' });

  it('says who will see it, sends, and confirms how many pages show it', async () => {
    const box = openDialog();
    expect(screen.getByRole('dialog')).toHaveTextContent(/20 seconds to everyone who has this room open right now/);
    expect(sendNow()).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Round 2 is open' } });
    fireEvent.click(sendNow());

    expect(await screen.findByText('Your message is showing on 3 open pages.')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(c => c[1]?.method === 'POST')!;
    expect(call[0]).toBe('/api/rooms/room-1/admin/room-message');
    expect(JSON.parse(String(call[1]!.body))).toEqual({ message: 'Round 2 is open' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['nobody has a page open', 200, { reached: 0 }, /nobody saw it/],
    ['the server refuses', 429, { error: 'Wait a moment' }, /Wait a moment/],
  ])('keeps the words and says why when %s', async (_why, status, body, words) => {
    posted = { status, body };
    const box = openDialog();
    fireEvent.change(box, { target: { value: 'Round 2 is open' } });
    fireEvent.click(sendNow());
    // waitFor, not findBy: the dialog's lazy half may take the stand-in's place meanwhile.
    await waitFor(() => expect(screen.getByText(words)).toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Round 2 is open');
  });
});
