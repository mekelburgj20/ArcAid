import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import { useRoom } from '../contexts/RoomContext';
import { useToast } from '../components/Toast';
import { DateTimeField } from '../components/EventSettingsFields';
import { FormInset, FormSwitch, Labelled } from '../components/tournamentFormParts';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { Select, TextArea, TextInput } from '../components/parts/Field';
import { SkeletonRows } from '../components/parts/Skeleton';
import type { JumpItem } from '../components/parts/JumpList';
import { parseServerDate } from '../lib/format';
import { isoToLocalInput, localInputToIso } from '../lib/localDateTime';

// ── Types ──

interface Announcement {
  id: string;
  title: string;
  body: string | null;
  image_url: string | null;
  cta_url: string | null;
  cta_label: string | null;
  type: string;
  event_datetime: string | null;
  display_from: string;
  display_until: string | null;
  sort_order: number;
  created_at: string;
}

interface ShelfItem {
  id: string;
  type: string;
  url: string;
  title: string;
  thumbnail: string | null;
  description: string | null;
  sort_order: number;
}

interface SocialLink {
  type: string;
  url: string;
  label?: string;
}

interface PinnedMessage {
  content: string;
  enabled: boolean;
}

interface FeedSettings {
  enabledTypes: string[];
  stalenessThresholdDays: number;
}

/** What the server posts and lets a room switch off (`LobbyFeedService.emit` and its callers). */
const FEED_TYPES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'new_high_score', label: 'New high scores' },
  { id: 'rank_change', label: 'Moves up the board' },
  { id: 'score_posted', label: 'Scores posted' },
  { id: 'tournament_active', label: 'Games going live' },
  { id: 'tournament_results', label: 'Tournament results' },
  { id: 'player_milestone', label: 'Player milestones' },
  { id: 'staleness_challenge', label: 'Quiet game challenges' },
  { id: 'streak_extended', label: 'Weekly play streaks' },
];

const ANNOUNCEMENT_TYPES: Record<string, string> = {
  announcement: 'Announcement', tournament: 'Tournament', new_table: 'New Table', event: 'Event',
};

const JUMP: JumpItem[] = [
  { id: 'lobby-messages', title: 'Messages', tone: 'cyan' },
  { id: 'lobby-links', title: 'Links', tone: 'pink' },
  { id: 'lobby-feed', title: 'Activity feed', tone: 'violet' },
];

const SOCIAL_PLATFORMS: Record<string, string> = {
  youtube: 'YouTube', twitch: 'Twitch', twitter: 'X (Twitter)', discord: 'Discord', instagram: 'Instagram', custom: 'Other',
};

function detectPlatform(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (h.includes('youtube.com') || h.includes('youtu.be')) return 'youtube';
    if (h.includes('twitch.tv')) return 'twitch';
    if (h.includes('twitter.com') || h.includes('x.com')) return 'twitter';
    if (h.includes('discord.gg') || h.includes('discord.com')) return 'discord';
    if (h.includes('instagram.com')) return 'instagram';
  } catch { /* not a URL: custom */ }
  return 'custom';
}

function announcementStatus(a: Announcement): { label: string; color: string } {
  const now = new Date();
  const from = parseServerDate(a.display_from);
  const until = parseServerDate(a.display_until);
  if (until && until < now) return { label: 'Ended', color: 'text-muted' };
  if (from && from > now) return { label: `Shows from ${from.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`, color: 'text-neon-blue' };
  return { label: 'Showing', color: 'text-neon-green' };
}

// ── Component ──

export default function LobbyAdmin() {
  const { roomId } = useRoom();
  const { toast } = useToast();

  // Social links
  const [socialLinks, setSocialLinks] = useState<SocialLink[]>([]);
  // Pinned message
  const [pinned, setPinned] = useState<PinnedMessage>({ content: '', enabled: false });
  // Announcements
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [annForm, setAnnForm] = useState<Partial<Announcement> | null>(null);
  // Shelf
  const [shelf, setShelf] = useState<ShelfItem[]>([]);
  const [shelfForm, setShelfForm] = useState<{ url: string; title: string; description: string } | null>(null);
  // Feed settings
  const [feedSettings, setFeedSettings] = useState<FeedSettings>({
    enabledTypes: FEED_TYPES.map(t => t.id),
    stalenessThresholdDays: 14,
  });

  const [loading, setLoading] = useState(true);
  // Not loaded = nothing to edit: a save from empty boxes would wipe the room's.
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ask, confirmDialog] = useConfirm();

  // ── Load all data ──
  // State is set in the promise callbacks, after the reads answer (X8.2).
  const loadData = useCallback(() => Promise.all([
    api.get<{ socialLinks?: SocialLink[]; pinnedMessage?: PinnedMessage; feedSettings?: Partial<FeedSettings> }>(`/rooms/${roomId}/lobby/config`),
    api.get<Announcement[]>(`/rooms/${roomId}/lobby/announcements/all`),
    api.get<ShelfItem[]>(`/rooms/${roomId}/lobby/shelf`),
  ])
    .then(([configRes, annRes, shelfRes]) => {
      setSocialLinks(configRes.socialLinks || []);
      if (configRes.pinnedMessage) setPinned(configRes.pinnedMessage);
      if (configRes.feedSettings) setFeedSettings(prev => ({ ...prev, ...configRes.feedSettings }));
      setFailed(false);
      setAnnouncements(annRes);
      setShelf(shelfRes);
    })
    .catch(() => setFailed(true))
    .finally(() => setLoading(false)), [roomId]);

  useEffect(() => { loadData(); }, [loadData]);

  /** Runs a write and says how it went; false when it failed. */
  const write = async (action: () => Promise<unknown>, done: string, failedText: string): Promise<boolean> => {
    setSaving(true);
    try {
      await action();
      toast(done, 'success');
      return true;
    } catch {
      toast(failedText, 'error');
      return false;
    } finally {
      setSaving(false);
    }
  };

  // ── Save config (social links, pinned, feed settings) ──
  const saveConfig = (partial: { socialLinks?: SocialLink[]; pinnedMessage?: PinnedMessage; feedSettings?: FeedSettings }, done: string) =>
    write(() => api.put(`/rooms/${roomId}/lobby/config`, partial), done, 'Could not save. Try again.');

  // ── Social Links ──
  const addSocialLink = () => {
    setSocialLinks([...socialLinks, { type: 'custom', url: '', label: '' }]);
  };
  const removeSocialLink = async (i: number) => {
    const next = socialLinks.filter((_, idx) => idx !== i);
    if (await saveConfig({ socialLinks: next }, 'Link removed.')) setSocialLinks(next);
  };
  const updateSocialLink = (i: number, field: keyof SocialLink, value: string) => {
    setSocialLinks(socialLinks.map((link, idx) => idx !== i ? link
      : { ...link, [field]: value, ...(field === 'url' ? { type: detectPlatform(value) } : {}) }));
  };
  const saveSocialLinks = () => saveConfig({ socialLinks }, 'Links saved.');

  // ── Pinned Message ──
  const savePinned = () => saveConfig({ pinnedMessage: pinned }, 'Pinned message saved.');

  // ── Announcements ──
  const saveAnnouncement = async () => {
    if (!annForm?.title) return;
    // An emptied "Show from" means now.
    const body = { ...annForm, display_from: annForm.display_from || new Date().toISOString() };
    const ok = await write(
      () => annForm.id
        ? api.put(`/rooms/${roomId}/lobby/announcements/${annForm.id}`, body)
        : api.post(`/rooms/${roomId}/lobby/announcements`, body),
      'Announcement saved.', 'Could not save the announcement. Try again.',
    );
    if (!ok) return;
    setAnnForm(null);
    loadData();
  };
  const deleteAnnouncement = async (id: string) => {
    if (!await ask({ title: 'Delete this announcement?', message: 'Players no longer see it in the Lobby.', confirmLabel: 'Delete' })) return;
    if (await write(() => api.delete(`/rooms/${roomId}/lobby/announcements/${id}`), 'Announcement deleted.', 'Could not delete the announcement. Try again.')) {
      setAnnouncements(list => list.filter(a => a.id !== id));
      setAnnForm(form => form?.id === id ? null : form);
    }
  };

  // ── Shelf ──
  const saveShelfItem = async () => {
    if (!shelfForm?.url || !shelfForm?.title) return;
    if (!await write(() => api.post(`/rooms/${roomId}/lobby/shelf`, shelfForm), 'Added to the shelf.', 'Could not add it. Try again.')) return;
    setShelfForm(null);
    loadData();
  };
  const deleteShelfItem = async (id: string) => {
    if (!await ask({ title: 'Remove this item?', message: 'It comes off the community shelf.', confirmLabel: 'Remove' })) return;
    if (await write(() => api.delete(`/rooms/${roomId}/lobby/shelf/${id}`), 'Removed from the shelf.', 'Could not remove it. Try again.')) {
      setShelf(list => list.filter(s => s.id !== id));
    }
  };

  // ── Feed Settings ──
  const toggleFeedType = (type: string) => {
    const next = { ...feedSettings };
    if (next.enabledTypes.includes(type)) {
      next.enabledTypes = next.enabledTypes.filter(t => t !== type);
    } else {
      next.enabledTypes = [...next.enabledTypes, type];
    }
    setFeedSettings(next);
  };
  const saveFeedSettings = () => saveConfig({ feedSettings }, 'Feed settings saved.');

  const heading = <PageTitle title="Lobby" sub="What players see on the room's Lobby page." />;
  if (loading || failed) {
    return (
      <PageShell width="admin">
        {heading}
        <div className="mt-6">
          {loading
            ? <SkeletonRows count={5} label="Loading the Lobby settings" />
            : <p className="text-sm ink-danger" role="alert">Could not load the Lobby settings. Reload the page to try again.</p>}
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      {confirmDialog}
      {heading}
      <PageShell width="admin" jump={JUMP} className="mt-6">
        <PanelGroup id="lobby-messages" tone="cyan" title="Messages">
          <Panel wide title="Announcements">
            {announcements.length === 0 && !annForm && <p className="mb-4 text-sm text-muted">No announcements yet.</p>}
            {announcements.length > 0 && (
              <ul className="m-0 mb-4 list-none space-y-2 p-0" aria-label="Announcements">
                {announcements.map(a => {
                  const status = announcementStatus(a);
                  return (
                    <li key={a.id} className="flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                      <div className="min-w-0">
                        <span className="text-sm font-semibold text-primary wrap-anywhere">{a.title}</span>
                        <p className="mt-0.5 text-[13px] text-muted">
                          {ANNOUNCEMENT_TYPES[a.type] ?? 'Announcement'} · <span className={status.color}>{status.label}</span>
                        </p>
                        {a.body && <p className="mt-1 text-sm text-muted wrap-anywhere">{a.body}</p>}
                      </div>
                      <div role="group" aria-label={`Actions for ${a.title}`} className="flex shrink-0 flex-wrap gap-2">
                        <Button variant="secondary" size="xs" onClick={() => setAnnForm(a)}>Edit</Button>
                        <Button variant="danger" size="xs" disabled={saving} onClick={() => deleteAnnouncement(a.id)}>Delete</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {annForm ? (
              <FormInset>
                <h4 className="text-sm font-semibold text-primary">{annForm.id ? 'Edit announcement' : 'New announcement'}</h4>
                <TextInput id="ann-title" label="Title" value={annForm.title || ''} onChange={e => setAnnForm({ ...annForm, title: e.target.value })} />
                <TextArea id="ann-body" label="Message" optional value={annForm.body || ''} onChange={e => setAnnForm({ ...annForm, body: e.target.value })} />
                <div className="grid gap-x-6 gap-y-5 lg:grid-cols-2">
                  <Select id="ann-type" label="Kind" value={annForm.type || 'announcement'} onChange={e => setAnnForm({ ...annForm, type: e.target.value })}>
                    {Object.entries(ANNOUNCEMENT_TYPES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </Select>
                  <Labelled label="Count down to (optional)" hint="Shows a countdown on the card.">
                    <DateTimeField label="Count down to" value={isoToLocalInput(annForm.event_datetime)} onChange={v => setAnnForm({ ...annForm, event_datetime: localInputToIso(v) })} />
                  </Labelled>
                  <TextInput id="ann-link" label="Link" optional type="url" placeholder="https://..." value={annForm.cta_url || ''} onChange={e => setAnnForm({ ...annForm, cta_url: e.target.value })} />
                  <TextInput id="ann-link-text" label="Link text" optional placeholder="Learn more" value={annForm.cta_label || ''} onChange={e => setAnnForm({ ...annForm, cta_label: e.target.value })} />
                  <Labelled label="Show from (optional)" hint="Your own time zone. Empty = right away.">
                    <DateTimeField label="Show from" value={isoToLocalInput(annForm.display_from)} onChange={v => setAnnForm({ ...annForm, display_from: localInputToIso(v) ?? undefined })} />
                  </Labelled>
                  <Labelled label="Hide after (optional)" hint="Empty = it stays until you delete it.">
                    <DateTimeField label="Hide after" value={isoToLocalInput(annForm.display_until)} onChange={v => setAnnForm({ ...annForm, display_until: localInputToIso(v) })} />
                  </Labelled>
                </div>
                <div className="flex flex-wrap justify-end gap-3">
                  <Button variant="secondary" size="sm" onClick={() => setAnnForm(null)}>Cancel</Button>
                  <Button size="sm" onClick={saveAnnouncement} disabled={saving || !annForm.title}>Save announcement</Button>
                </div>
              </FormInset>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setAnnForm({ type: 'announcement' })}>New announcement</Button>
            )}
          </Panel>

          <Panel wide title="Pinned message">
            <div className="space-y-5">
              <FormSwitch label="Show the pinned message" help="A banner at the top of the Lobby." checked={pinned.enabled} onChange={enabled => setPinned({ ...pinned, enabled })} />
              <TextArea id="lobby-pinned" label="Message" value={pinned.content} onChange={e => setPinned({ ...pinned, content: e.target.value })} placeholder="Write a message for the lobby banner..." />
              <Button size="sm" onClick={savePinned} disabled={saving}>Save message</Button>
            </div>
          </Panel>
        </PanelGroup>

        <PanelGroup id="lobby-links" tone="pink" title="Links">
          <Panel wide title="Social links">
            {socialLinks.length === 0 && <p className="mb-4 text-sm text-muted">No links yet.</p>}
            {socialLinks.length > 0 && (
              <ul className="m-0 mb-4 list-none space-y-2 p-0" aria-label="Social links">
                {socialLinks.map((link, i) => (
                  <li key={i} className="grid gap-x-4 gap-y-3 rounded bg-raised/60 px-3 py-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-end">
                    <TextInput id={`social-url-${i}`} label="Link" type="url" placeholder="https://..." value={link.url} onChange={e => updateSocialLink(i, 'url', e.target.value)} />
                    <Select id={`social-type-${i}`} label="Site" value={link.type} onChange={e => updateSocialLink(i, 'type', e.target.value)}>
                      {Object.entries(SOCIAL_PLATFORMS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </Select>
                    <TextInput id={`social-label-${i}`} label="Name" optional value={link.label || ''} onChange={e => updateSocialLink(i, 'label', e.target.value)} />
                    <Button variant="danger" size="sm" className="min-h-11 justify-self-start" aria-label={`Remove link ${i + 1}`} disabled={saving} onClick={() => removeSocialLink(i)}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-3">
              <Button variant="secondary" size="sm" onClick={addSocialLink}>Add link</Button>
              <Button size="sm" onClick={saveSocialLinks} disabled={saving}>Save links</Button>
            </div>
          </Panel>

          <Panel wide title="Community shelf">
            <p className="mb-4 text-sm text-muted">Videos, clips, articles and links for your community.</p>
            {shelf.length > 0 && (
              <ul className="m-0 mb-4 list-none space-y-2 p-0" aria-label="Community shelf">
                {shelf.map(item => (
                  <li key={item.id} className="flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <div className="min-w-0">
                      <a href={item.url} target="_blank" rel="noopener noreferrer" className="part-focus text-sm font-semibold text-neon-cyan underline wrap-anywhere">{item.title}</a>
                      {item.description && <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">{item.description}</p>}
                    </div>
                    <Button variant="danger" size="xs" className="shrink-0 self-start sm:self-auto" aria-label={`Remove ${item.title}`} disabled={saving} onClick={() => deleteShelfItem(item.id)}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
            {shelfForm ? (
              <FormInset>
                <TextInput id="shelf-url" label="Link" type="url" placeholder="https://..." value={shelfForm.url} onChange={e => setShelfForm({ ...shelfForm, url: e.target.value })} />
                <TextInput id="shelf-title" label="Title" value={shelfForm.title} onChange={e => setShelfForm({ ...shelfForm, title: e.target.value })} />
                <TextInput id="shelf-description" label="Description" optional value={shelfForm.description} onChange={e => setShelfForm({ ...shelfForm, description: e.target.value })} />
                <div className="flex flex-wrap justify-end gap-3">
                  <Button variant="secondary" size="sm" onClick={() => setShelfForm(null)}>Cancel</Button>
                  <Button size="sm" onClick={saveShelfItem} disabled={saving || !shelfForm.url || !shelfForm.title}>Add to shelf</Button>
                </div>
              </FormInset>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setShelfForm({ url: '', title: '', description: '' })}>Add item</Button>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="lobby-feed" tone="violet" title="Activity feed">
          <Panel wide title="What the feed posts">
            <div className="space-y-5">
              <fieldset className="mx-0 min-w-0 border-0 p-0">
                <legend className="part-field__label mb-2 p-0">Posts</legend>
                <div className="grid gap-x-4 gap-y-1 rounded bg-raised/60 p-2 sm:grid-cols-2 2xl:grid-cols-3">
                  {FEED_TYPES.map(t => (
                    <label key={t.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded px-2 py-1.5 text-sm text-primary hover:bg-raised">
                      <input type="checkbox" checked={feedSettings.enabledTypes.includes(t.id)} onChange={() => toggleFeedType(t.id)} className="part-focus h-4 w-4 shrink-0 accent-neon-cyan" />
                      {t.label}
                    </label>
                  ))}
                </div>
                {feedSettings.enabledTypes.length === 0 && <p className="mt-2 text-[13px] text-neon-amber">With none ticked, the feed posts everything. Tick at least one.</p>}
              </fieldset>
              <TextInput
                id="feed-staleness" label="Challenge a quiet game after" type="number" min={1} max={90} className="max-w-xs"
                hint="Days without a score."
                value={feedSettings.stalenessThresholdDays}
                onChange={e => setFeedSettings({ ...feedSettings, stalenessThresholdDays: parseInt(e.target.value) || 14 })}
              />
              <Button size="sm" onClick={saveFeedSettings} disabled={saving}>Save feed settings</Button>
            </div>
          </Panel>
        </PanelGroup>
      </PageShell>
    </PageShell>
  );
}
