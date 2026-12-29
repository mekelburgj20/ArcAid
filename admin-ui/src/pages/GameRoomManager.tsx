import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { FormSwitch, Labelled, Segments } from '../components/tournamentFormParts';
import ConfirmModal from '../components/ConfirmModal';
import { Dialog } from '../components/parts/Dialog';
import Button, { ButtonLink } from '../components/parts/Button';
import { TextArea, TextInput } from '../components/parts/Field';

interface Room {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_public: boolean;
  short_tag: string | null;
  /** S22 Phase 2 (v2.44.0) — super-admin room suspension. */
  suspended_at?: string | null;
  suspended_by?: string | null;
  suspended_reason?: string | null;
}

export default function GameRoomManager() {
  const { toast } = useToast();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editTarget, setEditTarget] = useState<Room | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Room | null>(null);
  // S22 Phase 2 (v2.44.0) — suspend/unsuspend
  const [suspendTarget, setSuspendTarget] = useState<Room | null>(null);
  const [unsuspendTarget, setUnsuspendTarget] = useState<Room | null>(null);
  const [suspendReason, setSuspendReason] = useState('');
  const [suspending, setSuspending] = useState(false);
  const suspendReasonRef = useRef<HTMLInputElement>(null);

  // Form state
  const [formName, setFormName] = useState('');
  const [formSlug, setFormSlug] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formIsPublic, setFormIsPublic] = useState(true);
  const [formShortTag, setFormShortTag] = useState('');
  // Standalone-room Phase 1 (v2.32.0) — Connected/Standalone choice, create-only.
  const [formMode, setFormMode] = useState<'connected' | 'standalone'>('connected');
  // Rooms created as standalone THIS session, so the onboarding-message copy
  // can branch even though GET /admin/rooms doesn't return game_room_settings.
  const [standaloneRoomIds, setStandaloneRoomIds] = useState<Set<string>>(new Set());

  // The read sets state in its promise callbacks (X8.2). A reload after an
  // action keeps the list on screen until the answer arrives.
  const readRooms = () => {
    api.get<Room[]>('/admin/rooms')
      .then(list => { setRooms(list); setFailed(false); })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  };
  useEffect(() => { readRooms(); }, []);

  // G6 — the "add the bot to your server" link for the onboarding message.
  // Null when the Discord application isn't configured; the step then points
  // at the same link on the room's Settings page instead.
  const [botInviteUrl, setBotInviteUrl] = useState<string | null>(null);
  useEffect(() => {
    api.get<{ url?: string | null }>('/auth/discord/bot-invite')
      .then(r => setBotInviteUrl(typeof r?.url === 'string' ? r.url : null))
      .catch(() => setBotInviteUrl(null));
  }, []);

  const resetForm = () => {
    setFormName('');
    setFormSlug('');
    setFormDescription('');
    setFormIsPublic(true);
    setFormShortTag('');
    setFormMode('connected');
    setShowCreate(false);
    setEditTarget(null);
  };

  const handleCreate = async () => {
    if (!formName.trim() || !formSlug.trim()) return;
    setSaving(true);
    try {
      const result = await api.post<{ success: boolean; room: Room }>('/admin/rooms', {
        name: formName.trim(),
        slug: formSlug.trim().toLowerCase(),
        description: formDescription.trim(),
        is_public: formIsPublic,
        short_tag: formShortTag.trim() || null,
        mode: formMode,
      });
      if (formMode === 'standalone' && result?.room?.id) {
        setStandaloneRoomIds(prev => new Set(prev).add(result.room.id));
      }
      toast('Room created', 'success');
      resetForm();
      readRooms();
    } catch (err) {
      toast((err as Error).message || 'Failed to create room', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleEdit = async () => {
    if (!editTarget || !formName.trim() || !formSlug.trim()) return;
    setSaving(true);
    try {
      await api.put(`/admin/rooms/${editTarget.id}`, {
        name: formName.trim(),
        slug: formSlug.trim().toLowerCase(),
        description: formDescription.trim(),
        is_public: formIsPublic,
        short_tag: formShortTag.trim() || null,
      });
      toast('Room updated', 'success');
      resetForm();
      readRooms();
    } catch (err) {
      toast((err as Error).message || 'Failed to update room', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.delete(`/admin/rooms/${deleteTarget.id}`);
      toast('Room deleted', 'success');
      setDeleteTarget(null);
      readRooms();
    } catch (err) {
      toast((err as Error).message || 'Failed to delete room', 'error');
    }
  };

  const startEdit = (room: Room) => {
    setEditTarget(room);
    setFormName(room.name);
    setFormSlug(room.slug);
    setFormDescription(room.description);
    setFormIsPublic(room.is_public);
    setFormShortTag(room.short_tag || '');
    setShowCreate(false);
  };

  const [copiedRoomId, setCopiedRoomId] = useState<string | null>(null);

  const copyOnboardingMessage = async (room: Room) => {
    const origin = window.location.origin;
    // Standalone-room Phase 1 (v2.32.0) — this list only knows about a room's
    // mode if it was created standalone THIS session (GET /admin/rooms doesn't
    // return game_room_settings). Falls back to the connected steps otherwise,
    // which matches today's back-compat behavior for every pre-existing room.
    const isStandalone = standaloneRoomIds.has(room.id);
    const quickSetup = isStandalone
      ? [
          `QUICK SETUP`,
          `1. Log in and go to Settings`,
          `2. Set your theme and branding (logo, background, colors)`,
          `3. Set your timezone in Tournament Defaults`,
          `4. Go to Game Library and import games (VPS or VPXS Wizard)`,
          `5. Go to Tournaments and create your first tournament`,
          `6. Share your public scoreboard link with your community: ${origin}/${room.slug}/`,
        ]
      : [
          `QUICK SETUP`,
          `1. Log in and go to Settings`,
          `2. Add the Arcaid bot to your Discord server (as someone with Manage Server): ${botInviteUrl ?? 'use "Add the bot to Discord" in Settings → Discord'}`,
          `3. Enter your Discord Guild ID and default Announcement Channel ID (admin bot commands need the server Administrator permission)`,
          `4. Enter your iScored credentials and Public URL`,
          `5. Set your timezone in Tournament Defaults`,
          `6. Go to Game Library and import games (VPS or VPXS Wizard)`,
          `7. Go to Tournaments and create your first tournament`,
        ];
    const message = [
      `Welcome to Arcaid! Here's everything you need to get started with your game room "${room.name}".`,
      ``,
      `LOGIN`,
      `URL: ${origin}/${room.slug}/login`,
      `(Your username and password have been provided separately.)`,
      ``,
      `PUBLIC SCOREBOARD`,
      `Share this with your community: ${origin}/${room.slug}/`,
      ``,
      ...quickSetup,
      ``,
      `HELP`,
      `Your admin panel has a Help page in the sidebar with a complete setup guide and Discord command reference.`,
      ``,
      `Picks: ${origin}/${room.slug}/picks`,
      `Player Stats: ${origin}/${room.slug}/players`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(message);
      setCopiedRoomId(room.id);
      setTimeout(() => setCopiedRoomId(null), 2000);
    } catch {
      toast('Failed to copy', 'error');
    }
  };

  // S22 Phase 2 (v2.44.0) — suspend/unsuspend. Idempotent on the server;
  // re-fetches the list afterward so the badge/button reflect the new state.
  const handleSuspend = async () => {
    if (!suspendTarget) return;
    setSuspending(true);
    try {
      await api.post(`/admin/rooms/${suspendTarget.id}/suspend`, {
        reason: suspendReason.trim() || undefined,
      });
      toast(`${suspendTarget.name} suspended`, 'success');
      setSuspendTarget(null);
      setSuspendReason('');
      readRooms();
    } catch (err) {
      toast((err as Error).message || 'Failed to suspend room', 'error');
    } finally {
      setSuspending(false);
    }
  };

  const handleUnsuspend = async () => {
    if (!unsuspendTarget) return;
    try {
      await api.post(`/admin/rooms/${unsuspendTarget.id}/unsuspend`, {});
      toast(`${unsuspendTarget.name} unsuspended`, 'success');
      setUnsuspendTarget(null);
      readRooms();
    } catch (err) {
      toast((err as Error).message || 'Failed to unsuspend room', 'error');
    }
  };

  const autoSlug = (name: string) => {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, '');
  };

  const showForm = showCreate || editTarget;

  return (
    <PageShell width="admin">
      <PageTitle
        title="Game Rooms"
        sub="Create, edit, suspend and delete rooms."
        actions={!showForm && <Button size="sm" onClick={() => { resetForm(); setShowCreate(true); }}>Create room</Button>}
      />
      <div className="mt-6 grid gap-5">
      {showForm && (
        // Keyed by the room, so Edit on another row brings the form into view again.
        <Panel key={editTarget?.id ?? 'new'} title={editTarget ? `Edit ${editTarget.name}` : 'Create room'}>
          <form
            className="space-y-5"
            onSubmit={e => { e.preventDefault(); void (editTarget ? handleEdit() : handleCreate()); }}
          >
            {!editTarget && (
              <Labelled
                label="Room type"
                hint={formMode === 'connected' ? 'Set up for a Discord server and an iScored board.' : 'Web only. No Discord server or iScored board needed.'}
              >
                <Segments
                  label="Room type" value={formMode} onChange={setFormMode}
                  options={[{ value: 'connected', label: 'Connected' }, { value: 'standalone', label: 'Standalone' }]}
                />
              </Labelled>
            )}
            <div className="grid gap-x-6 gap-y-5 lg:grid-cols-2">
              <TextInput
                id="room-name" label="Room name" autoFocus value={formName} placeholder="My Game Room"
                onChange={e => {
                  setFormName(e.target.value);
                  if (!editTarget) setFormSlug(autoSlug(e.target.value));
                }}
              />
              <TextInput
                id="room-slug" label="Web address" value={formSlug} placeholder="my_game_room"
                hint={`The room is at /${formSlug || 'my_game_room'}. Lowercase letters, numbers and _ only.${editTarget ? ' Old links stop working when this changes.' : ''}`}
                onChange={e => setFormSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
              />
              <TextArea
                id="room-description" label="Description" optional rows={2} value={formDescription}
                placeholder="A line about this room" onChange={e => setFormDescription(e.target.value)}
              />
              <TextInput
                id="room-tag" label="Short tag" optional value={formShortTag} maxLength={6}
                placeholder={formSlug ? formSlug.slice(0, 6).toUpperCase() : 'e.g. RTX'}
                hint="Up to 6 characters, shown on the Global Scoreboard. Left empty, the web address is used."
                onChange={e => setFormShortTag(e.target.value.toUpperCase().slice(0, 6))}
              />
            </div>
            <FormSwitch
              label="Listed on Arcaid" help="Off: people reach the room only by its link."
              checked={formIsPublic} onChange={setFormIsPublic}
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={saving || !formName.trim() || !formSlug.trim()}>
                {saving ? 'Saving...' : editTarget ? 'Save changes' : 'Create'}
              </Button>
              <Button variant="secondary" size="sm" onClick={resetForm}>Cancel</Button>
            </div>
          </form>
        </Panel>
      )}

      <Panel title="Rooms">
        {loading ? (
          <SkeletonRows count={5} label="Loading rooms" />
        ) : failed ? (
          <p className="text-sm ink-danger" role="alert">Could not load the rooms. Reload the page to try again.</p>
        ) : rooms.length === 0 ? (
          <p className="text-sm text-muted">No game rooms yet. Press Create room to start one.</p>
        ) : (
          <ul className="m-0 list-none space-y-2 p-0" aria-label="Rooms">
            {rooms.map(room => (
              <li key={room.id} className="flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 2xl:flex-row 2xl:items-center 2xl:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-primary wrap-anywhere">{room.name}</p>
                  <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                    /{room.slug} · {room.is_public ? 'Public' : 'Unlisted'}{room.short_tag && ` · ${room.short_tag}`}
                  </p>
                  {room.suspended_at && (
                    <p className="mt-0.5 text-[13px] ink-danger wrap-anywhere">Suspended{room.suspended_reason && `: ${room.suspended_reason}`}</p>
                  )}
                </div>
                <div role="group" aria-label={`Actions for ${room.name}`} className="flex flex-wrap gap-2 2xl:shrink-0">
                  <ButtonLink variant="secondary" size="xs" to={`/${room.slug}/admin/`}>Open admin</ButtonLink>
                  <ButtonLink variant="secondary" size="xs" to={`/${room.slug}/`}>View scoreboard</ButtonLink>
                  <Button variant="secondary" size="xs" onClick={() => copyOnboardingMessage(room)}>
                    {copiedRoomId === room.id ? 'Copied' : 'Copy welcome message'}
                  </Button>
                  <Button variant="secondary" size="xs" onClick={() => startEdit(room)}>Edit</Button>
                  {room.suspended_at
                    ? <Button variant="secondary" size="xs" onClick={() => setUnsuspendTarget(room)}>Unsuspend</Button>
                    : <Button variant="danger" size="xs" onClick={() => setSuspendTarget(room)}>Suspend</Button>}
                  <Button variant="danger" size="xs" onClick={() => setDeleteTarget(room)}>Delete</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      </div>

      {deleteTarget && (
        <ConfirmModal
          title="Delete Room"
          message={`Are you sure you want to delete "${deleteTarget.name}"? This will remove all tournaments, games, and scores in this room. This cannot be undone.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {/* S22 Phase 2 (v2.44.0) — suspend, with an optional reason (super-admin
          moderation context, not shown to the public — just to other admins
          reviewing this list and to the room's own admins when they hit the
          403). A Dialog (not ConfirmModal) since it needs the reason field. */}
      {suspendTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !suspending) { setSuspendTarget(null); setSuspendReason(''); } }}
          tone="red"
          label="Suspend Room"
          title={`Suspend "${suspendTarget.name}"?`}
          description="This hides the room from the public listing and blocks ALL access — including the room's own admins — until you unsuspend it."
          initialFocusRef={suspendReasonRef}
          footer={(
            <>
              <Button variant="secondary" onClick={() => { setSuspendTarget(null); setSuspendReason(''); }} disabled={suspending}>Cancel</Button>
              <Button variant="danger" onClick={handleSuspend} disabled={suspending} aria-busy={suspending || undefined}>
                {suspending ? 'Suspending...' : 'Suspend Room'}
              </Button>
            </>
          )}
        >
          <TextInput
            ref={suspendReasonRef}
            id="suspend-reason"
            label="Internal reason"
            optional
            value={suspendReason}
            onChange={(e) => setSuspendReason(e.target.value)}
            placeholder="Why is this room being suspended?"
            maxLength={500}
          />
        </Dialog>
      )}

      {unsuspendTarget && (
        <ConfirmModal
          title="Unsuspend Room"
          message={`Restore access to "${unsuspendTarget.name}"? It will reappear in the public listing and become accessible again.`}
          confirmLabel="Unsuspend"
          onConfirm={handleUnsuspend}
          onCancel={() => setUnsuspendTarget(null)}
        />
      )}
    </PageShell>
  );
}
