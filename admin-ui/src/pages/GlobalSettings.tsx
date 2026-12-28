import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useToast } from '../components/Toast';
import { useTheme } from '../components/themeContext';
import ThemePicker from '../components/ThemePicker';
import { MyFloorToggle } from '../components/FloorToggle';
import CalloutsCard from '../components/CalloutsCard';
import SigningKeysCard from '../components/SigningKeysCard';
import { SettingSwitchRow } from '../components/SettingRow';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import type { JumpItem } from '../components/parts/JumpList';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import Switch from '../components/parts/Switch';
import { useConfirm } from '../hooks/useConfirm';
import { useUnsavedGuard } from '../hooks/useUnsavedGuard';

/** Every key this page saves. A key the server never sent stays out of the save until it is changed. */
const GLOBAL_KEYS = [
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_ID',
  'DISCORD_CLIENT_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'JWT_SECRET',
  'PORT',
  'MAX_LOG_LINES',
  'BACKUP_RETENTION_DAYS',
  'ISCORED_API_ENABLED',
  'ISCORED_API_POLL_INTERVAL',
  'OPDB_API_KEY',
  'TWITCH_CLIENT_ID',
  'TWITCH_CLIENT_SECRET',
  'NOTIFY_HIGH_VALUE_DEFAULT_ON',
  'WEB_PUSH_VAPID_PUBLIC_KEY',
  'WEB_PUSH_VAPID_PRIVATE_KEY',
  'OG_META_ENABLED',
  'GLOBAL_DISCORD_GUILD_ID',
  'GLOBAL_DISCORD_INVITE_URL',
  'RA_USERNAME',
  'RA_API_KEY',
  'OPS_ALERT_ENABLED',
  'OPS_ALERT_DISCORD_USER_ID',
];

const SENSITIVE_KEYS = ['DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET', 'JWT_SECRET', 'OPDB_API_KEY', 'TWITCH_CLIENT_SECRET', 'WEB_PUSH_VAPID_PRIVATE_KEY', 'RA_API_KEY'];

const FIELDS: Record<string, { label: string; hint: string }> = {
  DISCORD_BOT_TOKEN: { label: 'Discord bot token', hint: 'From the Discord Developer Portal, under Bot.' },
  DISCORD_CLIENT_ID: { label: 'Discord client ID', hint: 'OAuth2 client ID, for Discord login.' },
  DISCORD_CLIENT_SECRET: { label: 'Discord client secret', hint: 'OAuth2 client secret. Stored encrypted.' },
  GOOGLE_CLIENT_ID: { label: 'Google client ID', hint: 'OAuth2 client ID, for Google login.' },
  GOOGLE_CLIENT_SECRET: { label: 'Google client secret', hint: 'OAuth2 client secret. Stored encrypted.' },
  JWT_SECRET: { label: 'JWT secret', hint: 'Signs every login token.' },
  PORT: { label: 'Port', hint: 'HTTP server port. Default 3001.' },
  MAX_LOG_LINES: { label: 'Max log lines', hint: 'The most log lines the API returns.' },
  BACKUP_RETENTION_DAYS: { label: 'Backup retention (days)', hint: 'How long automatic backups are kept.' },
  ISCORED_API_POLL_INTERVAL: { label: 'iScored poll interval (seconds)', hint: 'How often Arcaid asks iScored for new scores. Default 30. Takes effect on save.' },
  OPDB_API_KEY: { label: 'OPDB API key', hint: 'No longer used: the OPDB sync reads a public file. You can remove it.' },
  TWITCH_CLIENT_ID: { label: 'Twitch client ID', hint: 'For the IGDB arcade and console sync. Create an app at dev.twitch.tv/console.' },
  TWITCH_CLIENT_SECRET: { label: 'Twitch client secret', hint: 'Stored encrypted.' },
  WEB_PUSH_VAPID_PUBLIC_KEY: { label: 'Web push public key', hint: 'Make a pair with "npm run generate-vapid-keys". Push needs both keys; a new pair ends every existing browser subscription.' },
  WEB_PUSH_VAPID_PRIVATE_KEY: { label: 'Web push private key', hint: 'The other half of the pair. Stored encrypted.' },
  GLOBAL_DISCORD_GUILD_ID: { label: 'Community server ID', hint: 'The bot must be in this server. The one-click join button also needs its "Create Invite" permission there. Empty turns the whole feature off.' },
  GLOBAL_DISCORD_INVITE_URL: { label: 'Community invite link', hint: 'Optional https:// link to the same server, for players who would rather join by hand.' },
  RA_USERNAME: { label: 'RetroAchievements username', hint: 'The account the API key belongs to. Register free at retroachievements.org.' },
  RA_API_KEY: { label: 'RetroAchievements API key', hint: 'In RetroAchievements: Settings, then Keys. Stored encrypted.' },
  OPS_ALERT_DISCORD_USER_ID: { label: 'Send alerts to (Discord user ID)', hint: 'Needed for alerts to go out. The bot must share a server with this person.' },
};

/** On/off settings. `defaultOn`: on until the stored value is exactly "false", as the server reads it. */
const SWITCHES: Record<string, { label: string; help: string; defaultOn?: boolean }> = {
  ISCORED_API_ENABLED: { label: 'Use the iScored API', help: 'Reads scores through the iScored API. Off goes back to the slower browser method.', defaultOn: true },
  NOTIFY_HIGH_VALUE_DEFAULT_ON: { label: 'Big-moment DMs on by default', help: 'Players with Discord get a DM when they lose first place, win a tournament, or their pick is coming up or their queue runs low. A player\'s own choice always wins. Off: only players who turned it on.' },
  OG_META_ENABLED: { label: 'Link previews', help: 'Game and player links show a preview in Discord, Slack and similar apps. Turn off if previews misbehave; visitors see the normal page either way.', defaultOn: true },
  OPS_ALERT_ENABLED: { label: 'Operator alerts', help: 'Sends one DM when an account\'s iScored sync keeps failing.' },
};

/** What the server sends in place of a stored secret; posting it back leaves the secret alone. */
const isMaskedSecret = (value: string) => value.startsWith('mask:');

const JUMP: JumpItem[] = [
  { id: 'global-access', title: 'Access', tone: 'cyan' },
  { id: 'global-messages', title: 'Messages', tone: 'pink' },
  { id: 'global-scores', title: 'Scores', tone: 'ice' },
  { id: 'global-catalogue', title: 'Catalogue', tone: 'violet' },
  { id: 'global-server', title: 'Server', tone: 'cyan' },
  { id: 'global-mine', title: 'My look', tone: 'violet' },
];

interface SuperAdmin {
  discord_user_id: string;
  username?: string;
}

/**
 * Super-admin settings for the whole site, in groups with a jump list (G22,
 * after Room Settings). The Save bar covers the settings on this page; super
 * admins, chat responses, signing keys and your own theme save as you change them.
 */
export default function GlobalSettings() {
  const { toast } = useToast();
  const [ask, confirmDialog] = useConfirm();
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [baseline, setBaseline] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());

  // Super admins
  const [superAdmins, setSuperAdmins] = useState<SuperAdmin[]>([]);
  const [newAdminId, setNewAdminId] = useState('');
  const [addingAdmin, setAddingAdmin] = useState(false);
  const { personalTheme, setPersonalTheme } = useTheme();

  useEffect(() => {
    Promise.all([
      api.get<Record<string, string>>('/admin/settings'),
      api.get<SuperAdmin[]>('/admin/super-admins').catch(() => [] as SuperAdmin[]),
    ]).then(([settingsData, admins]) => {
      setSettings(settingsData);
      setBaseline(settingsData);
      setSuperAdmins(admins);
    }).catch(() => {
      toast('Failed to load settings', 'error');
    }).finally(() => setLoading(false));
  }, [toast]);

  const changedKeys = GLOBAL_KEYS.filter(key => (settings[key] ?? '') !== (baseline[key] ?? ''));
  const isDirty = changedKeys.length > 0;
  const markClean = useCallback(() => setBaseline(settings), [settings]);
  useUnsavedGuard(isDirty, ask, markClean);

  const handleChange = (key: string, value: string) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const toSave: Record<string, string> = {};
      for (const key of GLOBAL_KEYS) {
        if (settings[key] !== undefined) toSave[key] = settings[key];
      }
      await api.post('/admin/settings', toSave);
      setBaseline(settings);
      toast('Settings saved', 'success');
    } catch {
      toast('Failed to save settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleReveal = (key: string) => {
    setRevealed(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const handleAddSuperAdmin = async () => {
    if (!newAdminId.trim()) return;
    setAddingAdmin(true);
    try {
      await api.post('/admin/super-admins', { discord_user: newAdminId.trim() });
      setSuperAdmins(await api.get<SuperAdmin[]>('/admin/super-admins'));
      setNewAdminId('');
      toast('Super admin added', 'success');
    } catch (err) {
      toast((err as Error).message || 'Failed to add super admin', 'error');
    } finally {
      setAddingAdmin(false);
    }
  };

  const handleRemoveSuperAdmin = async (admin: SuperAdmin) => {
    if (!await ask({
      title: 'Remove this super admin?',
      message: `${admin.username || admin.discord_user_id} loses access to every room's admin pages and to these settings. You can add them again.`,
      confirmLabel: 'Remove',
    })) return;
    try {
      await api.delete(`/admin/super-admins/${admin.discord_user_id}`);
      setSuperAdmins(prev => prev.filter(a => a.discord_user_id !== admin.discord_user_id));
      toast('Super admin removed', 'success');
    } catch (err) {
      toast((err as Error).message || 'Failed to remove super admin', 'error');
    }
  };

  /** One text setting, staged for the Save bar. A stored secret arrives masked and is never shown. */
  const field = (key: string, type: 'text' | 'number' = 'text') => {
    const value = settings[key] ?? '';
    const masked = isMaskedSecret(value);
    const secret = SENSITIVE_KEYS.includes(key);
    return (
      <TextInput
        key={key}
        id={`global-${key}`}
        label={FIELDS[key].label}
        hint={FIELDS[key].hint}
        type={secret && !revealed.has(key) ? 'password' : type}
        autoComplete={secret ? 'new-password' : 'off'}
        value={masked ? '' : value}
        placeholder={masked ? 'Stored. Type to replace it.' : undefined}
        onChange={e => handleChange(key, e.target.value)}
        action={masked
          ? { label: 'Remove', title: 'Remove this stored secret', onClick: () => handleChange(key, '') }
          : secret ? { label: revealed.has(key) ? 'Hide' : 'Show', onClick: () => toggleReveal(key) } : undefined}
      />
    );
  };

  /** One on/off setting, staged for the Save bar. */
  const switchRow = (key: string) => {
    const { label, help, defaultOn } = SWITCHES[key];
    const on = defaultOn ? settings[key] !== 'false' : settings[key] === 'true';
    return (
      <SettingSwitchRow label={label} help={help}>
        <Switch checked={on} onChange={next => handleChange(key, String(next))} label={label} />
      </SettingSwitchRow>
    );
  };

  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Global Settings" />
        <div className="mt-6"><SkeletonRows count={6} label="Loading settings..." /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      {confirmDialog}
      {/* Same Save bar and `--page-top` as Room Settings. */}
      <div className="sticky top-[calc(3.75rem+env(safe-area-inset-top,0px))] max-md:pointer-coarse:top-[calc(4.25rem+env(safe-area-inset-top,0px))] md:top-0 z-20 bg-deep/95 backdrop-blur-sm -mx-4 px-4 py-3 mb-6 border-b border-border/20">
        <PageTitle
          title="Global Settings"
          actions={<>
            {isDirty && (
              <span className="text-[13px] text-neon-amber whitespace-nowrap">
                {changedKeys.length} unsaved change{changedKeys.length === 1 ? '' : 's'}
              </span>
            )}
            <Button onClick={handleSave} disabled={saving || !isDirty}>
              {saving ? 'Saving...' : 'Save All Changes'}
            </Button>
          </>}
        />
      </div>

      <PageShell width="admin" jump={JUMP} className="[--page-top:12rem] md:[--page-top:5.5rem]">
        <PanelGroup id="global-access" tone="cyan" title="Access" sub="Who runs Arcaid, and how people sign in.">
          <Panel wide title="Super admins">
            <p className="mb-4 text-sm text-muted">
              Super admins manage every game room, these settings and each other. Changes here apply at once.
            </p>
            {superAdmins.length > 0 ? (
              <div className="mb-5 space-y-2">
                {superAdmins.map(admin => (
                  <div key={admin.discord_user_id} className="flex items-center justify-between gap-3 rounded bg-raised/60 px-3 py-2">
                    <div className="min-w-0">
                      {admin.username && <p className="text-sm text-primary wrap-anywhere">{admin.username}</p>}
                      <p className={`font-mono wrap-anywhere ${admin.username ? 'text-xs text-faint' : 'text-sm text-primary'}`}>{admin.discord_user_id}</p>
                    </div>
                    <Button variant="danger" size="xs" aria-label={`Remove ${admin.username || admin.discord_user_id}`} onClick={() => handleRemoveSuperAdmin(admin)}>Remove</Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mb-5 text-sm text-muted">No super admins yet.</p>
            )}
            <div className="grid max-w-xl gap-3">
              <TextInput
                id="global-new-super-admin"
                label="Add a super admin"
                hint="Their Discord username or user ID."
                autoComplete="off"
                value={newAdminId}
                onChange={e => setNewAdminId(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleAddSuperAdmin(); }}
              />
              <Button variant="secondary" className="justify-self-start" onClick={handleAddSuperAdmin} disabled={addingAdmin || !newAdminId.trim()}>
                {addingAdmin ? 'Adding...' : 'Add super admin'}
              </Button>
            </div>
          </Panel>
          <Panel title="Discord app">
            <div className="grid gap-6">
              {field('DISCORD_BOT_TOKEN')}
              {field('DISCORD_CLIENT_ID')}
              {field('DISCORD_CLIENT_SECRET')}
            </div>
          </Panel>
          <Panel title="Google and login tokens">
            <div className="grid gap-6">
              {field('GOOGLE_CLIENT_ID')}
              {field('GOOGLE_CLIENT_SECRET')}
              {field('JWT_SECRET')}
            </div>
          </Panel>
        </PanelGroup>

        <PanelGroup id="global-messages" tone="pink" title="Messages" sub="How Arcaid reaches players, and what the bot says.">
          <Panel title="Community server">
            <p className="mb-5 text-sm text-muted">
              The bot can only DM someone who shares a server with it. A shared Arcaid server lets players in rooms without Discord get DMs too.
            </p>
            <div className="grid gap-6">
              {field('GLOBAL_DISCORD_GUILD_ID')}
              {field('GLOBAL_DISCORD_INVITE_URL')}
            </div>
          </Panel>
          <Panel title="Notifications">
            <div className="grid gap-6">
              {switchRow('NOTIFY_HIGH_VALUE_DEFAULT_ON')}
              {field('WEB_PUSH_VAPID_PUBLIC_KEY')}
              {field('WEB_PUSH_VAPID_PRIVATE_KEY')}
            </div>
          </Panel>
          <CalloutsCard />
        </PanelGroup>

        <PanelGroup id="global-scores" tone="ice" title="Scores" sub="Where scores come from, and which signatures count.">
          <Panel title="iScored sync">
            <div className="grid gap-6">
              {switchRow('ISCORED_API_ENABLED')}
              {field('ISCORED_API_POLL_INTERVAL', 'number')}
            </div>
          </Panel>
          <Panel title="Sync alerts">
            <div className="grid gap-6">
              {switchRow('OPS_ALERT_ENABLED')}
              {field('OPS_ALERT_DISCORD_USER_ID')}
            </div>
          </Panel>
          <SigningKeysCard />
        </PanelGroup>

        <PanelGroup id="global-catalogue" tone="violet" title="Catalogue" sub="Accounts the game catalogue is filled from.">
          <Panel title="IGDB (Twitch)">
            <div className="grid gap-6">
              {field('TWITCH_CLIENT_ID')}
              {field('TWITCH_CLIENT_SECRET')}
            </div>
          </Panel>
          <Panel title="RetroAchievements">
            <p className="mb-5 text-sm text-muted">
              Lets players add a missing console game from the Global Scoreboard search.
            </p>
            <div className="grid gap-6">
              {field('RA_USERNAME')}
              {field('RA_API_KEY')}
            </div>
          </Panel>
          {/* Only while one is stored, so it can be removed. */}
          {baseline.OPDB_API_KEY && <Panel title="OPDB">{field('OPDB_API_KEY')}</Panel>}
        </PanelGroup>

        <PanelGroup id="global-server" tone="cyan" title="Server" sub="The machine Arcaid runs on.">
          <Panel wide title="Limits and links">
            <div className="grid items-start gap-x-10 gap-y-6 lg:grid-cols-2">
              {field('PORT', 'number')}
              {field('MAX_LOG_LINES', 'number')}
              {field('BACKUP_RETENTION_DAYS', 'number')}
              {switchRow('OG_META_ENABLED')}
            </div>
          </Panel>
        </PanelGroup>

        <PanelGroup id="global-mine" tone="violet" title="My look" sub="Only for your account; saved as you change it.">
          {/* Kept here as well as in Display settings: a super admin may never
              open a public room page. Same control, same write. */}
          <Panel wide title="Theme">
            <div className="grid items-start gap-x-10 gap-y-6 lg:grid-cols-2">
              <ThemePicker
                id="my-theme"
                label="My theme"
                hint="On every game room and these admin pages. Also under Display settings in the user menu."
                value={personalTheme}
                onChange={setPersonalTheme}
                nullLabel="Use each room's default"
              />
              {/* G29 (v2.264.0): the viewer's carpet floor, saved at once. */}
              <MyFloorToggle look="settings" />
            </div>
          </Panel>
        </PanelGroup>
      </PageShell>
    </PageShell>
  );
}
