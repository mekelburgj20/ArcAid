import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { User as UserIcon, CheckCircle2, AlertCircle, AlertTriangle, Trash2, Link2, Unlink } from 'lucide-react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import LoginButtons from '../components/LoginButtons';
import AppearanceControl from '../components/AppearanceControl';
import ThemePicker from '../components/ThemePicker';
import { MyFloorToggle } from '../components/FloorToggle';
import { useTheme } from '../components/themeContext';
import { resolveAvatarUrl } from '../lib/avatar';
import { isGoogleUserId } from '../lib/identityProvider';
import { linkLabel } from '../lib/linkLabel';
import { buildPushErrorMessage } from '../lib/pushError';
import ThrowdownsSection from '../components/ThrowdownsSection';
import GlobalSharingSection from '../components/GlobalSharingSection';
import RecapPrivacySection from '../components/RecapPrivacySection';
import StandingsProfileSection from '../components/StandingsProfileSection';
import WitnessRecentPlays from '../components/WitnessRecentPlays';
import WitnessBuildChip from '../components/WitnessBuildChip';
import WitnessModelLabel from '../components/WitnessModelLabel';
import WitnessDeviceSupport from '../components/WitnessDeviceSupport';
import WitnessDevicePeople from '../components/WitnessDevicePeople';
import WitnessDevicePlays from '../components/WitnessDevicePlays';
import WitnessMoveRequests from '../components/WitnessMoveRequests';
import WitnessDeviceHealth from '../components/WitnessDeviceHealth';
import WitnessCabinetScreens from '../components/WitnessCabinetScreens';
import WitnessKitDownload from '../components/WitnessKitDownload';
import ArcaidPage from '../components/parts/ArcaidPage';
import Panel, { PanelGroup } from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { Dialog } from '../components/parts/Dialog';
import { TextInput } from '../components/parts/Field';
import type { PartTone } from '../components/parts/skin';
import { AW_BADGE_SRC, AW_BADGE_SRCSET } from '../lib/awTheme';
import { roomFetch } from '../lib/roomFetch';
import { useDepsChanged } from '../hooks/useDepsChanged';

type AvatarProvider = 'discord' | 'google';

interface ClaimState {
  aliases: string[];
  aliasCount: number;
  maxAliases: number;
  pending: { id: number; iscored_username: string; requested_at: string; room_name: string | null }[];
}

interface Profile {
  discord_user_id: string;
  display_name: string | null;
  avatar_hash: string | null;
  /** The EFFECTIVE avatar url — already resolved server-side from the preference. */
  avatar_url: string | null;
  avatar_fetched_at: string | null;
  aliases: string[];
  /** The user's stored choice; null = automatic (Discord avatar when they have one, else Google). */
  avatar_preference: AvatarProvider | null;
  /** What actually renders — differs from the preference if that provider has nothing stored. */
  avatar_effective: AvatarProvider | null;
  /** Raw per-provider avatars, for rendering the picker's options. */
  avatar_discord_hash: string | null;
  avatar_google_url: string | null;
}

type AvailabilityState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available' }
  | { status: 'unavailable'; reason: string };

const REASON_COPY: Record<string, string> = {
  too_short: 'Display name must be at least 2 characters.',
  too_long: 'Display name must be 32 characters or fewer.',
  invalid_chars: 'Letters, numbers, spaces, and `_ - .` only.',
  taken_display: 'Someone else has already taken this display name.',
  taken_alias: 'This name is in use as another player\'s iScored alias.',
};

/**
 * Response of GET/PUT /api/me/notification-settings (v2.72.0, Discord HQ).
 *
 * `discord` is the honest-status half: a bot may DM a user only while they
 * share a server with it, so the page states whether that's true rather than
 * showing five toggles that quietly do nothing.
 */
interface NotificationSettings {
  // Booleans keyed by type, plus `playReminderHours` (24 | 48 | 72) when set.
  prefs: Record<string, boolean | number>;
  types: string[];
  webPushTypes: string[];
  // Older servers omit this; the page falls back to DEFAULT_REMINDER_HOURS.
  playReminderHourOptions?: number[];
  discord: {
    available: boolean;
    reachable: boolean;
    via: 'global' | 'room_guild' | null;
    viaRoomName: string | null;
    gatewayReady: boolean;
    connectAvailable: boolean;
    inviteUrl: string | null;
  };
  nudge: { failedAt: string; type?: string; reason: string } | null;
}

const DEFAULT_REMINDER_HOURS = [24, 48, 72];

/**
 * G20 - the page's five groups, in page order. One entry drives the group's
 * heading, its colour, and its chip in the jump list, so the three cannot
 * disagree. A new settings panel goes INSIDE the group it belongs to; a new
 * group is a new entry here.
 */
const SETTINGS_GROUPS: Record<'personal' | 'scores' | 'devices' | 'notifications' | 'danger',
  { id: string; tone: PartTone; title: string; sub: string }> = {
  personal: { id: 'group-personal', tone: 'cyan', title: 'Personal', sub: 'Your name and picture, and how Arcaid looks to you.' },
  scores: { id: 'group-scores', tone: 'pink', title: 'Scores and tables', sub: 'Where your scores are shown, the names they count under, and the tables you own.' },
  devices: { id: 'group-devices', tone: 'violet', title: 'Accounts and devices', sub: 'The logins and the machines that are tied to this account.' },
  notifications: { id: 'group-notifications', tone: 'ice', title: 'Notifications', sub: 'What Arcaid tells you about, and how it reaches you.' },
  danger: { id: 'group-danger', tone: 'red', title: 'Danger zone', sub: 'This cannot be undone.' },
};

const NOTIF_TYPES: { key: string; label: string; helper: string }[] = [
  { key: 'tournamentWin', label: 'Tournament Win', helper: 'When you win a tournament.' },
  { key: 'turnToPick', label: 'Turn to Pick', helper: "When it's your turn to pick the next game." },
  { key: 'tournamentStarting', label: 'Tournament Starting', helper: 'When a tournament you can join is about to begin.' },
  { key: 'rankDethroned', label: 'Rank Dethroned', helper: 'When someone knocks you off a #1 spot.' },
  { key: 'friendScore', label: 'Friend Score', helper: 'When a player you follow posts a new score.' },
  { key: 'rotationReady', label: 'Rotation Ready', helper: "When you're in the running and the next rotation is about an hour away." },
  { key: 'queueLow', label: 'Queue Running Low', helper: 'When a rotation uses one of your queued picks and your queue is nearly empty.' },
  { key: 'playReminder', label: 'Not Played Yet', helper: "When a table has been live for a while and you haven't posted a score on it. You choose how long to wait." },
  { key: 'halfwayReminder', label: 'Halfway Point', helper: "When a table is halfway to its next rotation and you haven't posted a score on it." },
  { key: 'endingSoon', label: '3 Days Left', helper: 'Three days before a table closes, with where you stand.' },
  { key: 'inactiveReminder', label: '3 Days Without a Score', helper: "When you haven't posted a score in one of your rooms for three days." },
  { key: 'podiumLost', label: 'Knocked Off the Podium', helper: "About a day after you drop out of a table's top three." },
  { key: 'witnessPlayMove', label: 'Witness Play Moves', helper: 'When someone on a shared Arcaid Witness device asks to move plays to or from you, or answers your request.' },
  { key: 'standingsFlag', label: 'Score Not Verified', helper: 'When a new Arcaid Witness score of yours was not verified and earns no points in the Witness only standings, and why.' },
  { key: 'appealDecision', label: 'Appeal Decided', helper: 'When the Arcaid team has decided your appeal of a score that was not verified.' },
  { key: 'friendPassed', label: 'Passed by a Player You Follow', helper: 'When someone you follow beats your score on a Global Scoreboard table. One message a day at most, around noon US Central time.' },
  { key: 'pickHeld', label: 'Pick On Hold', helper: "When a game you queued has to wait because it was played recently, and when an admin answers your request to allow it once." },
  { key: 'overrideRequest', label: 'Exception Requests (admins)', helper: 'For room admins: when a player asks you to allow a queued game once before its cooldown ends.' },
];

// PushManager.subscribe wants the VAPID public key as raw bytes, but the
// server hands out the standard base64url string — decode it.
function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) output[i] = rawData.charCodeAt(i);
  return output;
}

/** The `?connect=` outcome DiscordCallback bounced back with, as the notice to show (v2.72.0). */
function readConnectOutcome(): { kind: 'success' | 'error'; text: string } | null {
  const params = new URLSearchParams(window.location.search);
  const outcome = params.get('connect');
  if (!outcome) return null;
  if (outcome === 'success') {
    return { kind: 'success', text: "You're connected — Arcaid can send you Discord DMs now." };
  }
  if (outcome === 'declined') {
    return {
      kind: 'error',
      text: 'Connection cancelled. You can try again, join manually, or use browser notifications instead.',
    };
  }
  return { kind: 'error', text: params.get('reason') || 'Something went wrong connecting to Discord.' };
}

export default function AccountSettings() {
  const { discordUser, playerToken, loginWithDiscord, loginWithGoogle, logoutPlayer, setViewerAvatar } = useViewerAuth();
  const { personalTheme, setPersonalTheme } = useTheme();
  const navigate = useNavigate();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [draft, setDraft] = useState('');
  const [availability, setAvailability] = useState<AvailabilityState>({ status: 'idle' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [loading, setLoading] = useState(true);
  const debounceRef = useRef<number | null>(null);

  // Avatar source picker (2026-08-17).
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarSaved, setAvatarSaved] = useState(false);

  // iScored alias claiming (identity arc P1, 2026-08-18).
  const [claims, setClaims] = useState<ClaimState | null>(null);
  const [claimInput, setClaimInput] = useState('');
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimMsg, setClaimMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Delete-account (danger zone): type-to-confirm modal + player-token DELETE.
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteConfirmRef = useRef<HTMLInputElement>(null);

  // Connected accounts (v2.36.0 — Google<->Discord identity linking).
  // A google:*-identity viewer sees a "Link Discord account" button; a
  // Discord-identity (canonical) viewer sees whichever google identities are
  // currently linked to them, with an unlink option each.
  const isGoogleIdentity = isGoogleUserId(discordUser?.discordId);
  const [links, setLinks] = useState<{ provider_user_id: string; created_at: string }[] | null>(null);

  // v2.141.0 (P7 part 3) — AtGames self-link. Ownership is proven by ONE
  // sign-in; the password goes to the server, the server goes to AtGames, and
  // only the `atgames:<account id>` link row survives — no player credential
  // is ever stored (owner ruling). The linked state itself rides in the same
  // `links` list the Google section uses; these fields are only the form.
  // v2.142.0 (P8) — Arcaid Witness cabinet pairing.
  const [witnessCode, setWitnessCode] = useState<string | null>(null);
  // W131.4 - bumped when a move request is sent, so the requests list reloads.
  const [moveRequestsVersion, setMoveRequestsVersion] = useState(0);
  const [witnessDevices, setWitnessDevices] = useState<{
    atgamesUniqueId: string; atgamesUsername: string | null; lastSeenAt: string | null;
    /** 'atgames' (cabinet) or 'desktop' (Castcade companion, v2.163.0); absent = cabinet. */
    deviceType?: 'atgames' | 'desktop';
    targetRoomId: string | null; targetRoomName: string | null;
    targetTournamentId: string | null; targetTournamentName: string | null;
    /** v2.175.0 (W37): with no room, true = Global Scoreboard only, false = All my rooms. */
    globalOnly?: boolean;
    globalFallback: boolean;
    /** W136: "Nowhere", nothing is recorded; absent on an older server. */
    nowhere?: boolean;
    /** W60: the Witness build the device last reported; null/absent = it never said. */
    appVersion?: string | null;
    appVersionAt?: string | null;
    /** W134: build numbers, shown while Test builds is on; an older server omits them. */
    appBuild?: number | null;
    stagedBuild?: number | null;
    offeredBuild?: number | null;
    deviceModel?: string | null;
    deviceModelName?: string | null;
    /** W99/W100: log pull + self-update state; an older server omits them. */
    autoUpdate?: boolean;
    testBuilds?: boolean;
    stagedVersion?: string | null;
    offeredVersion?: string | null;
    logsSupported?: boolean;
    /** W103: device health; an older server omits them. */
    heartbeatAt?: string | null;
    watching?: 'yes' | 'no' | 'unknown';
    updatePending?: boolean;
    lastScoreAt?: string | null;
    lastScoreTable?: string | null;
    /** W131 (ADR 0045): your place on a shared device; an older server omits them (= owner, alone). */
    role?: 'owner' | 'player';
    pairedByYou?: boolean;
    playerCount?: number;
    playingAs?: { userId: string; label: string | null; isDefault: boolean; isYou: boolean } | null;
    householdReady?: boolean;
  }[]>([]);
  // v2.175.0 (W37) — the one-time "devices now send to all your rooms" notice.
  const [w37NoticeHidden, setW37NoticeHidden] = useState<boolean>(() => {
    try { return localStorage.getItem('arcaid_w37_all_rooms_notice') === '1'; } catch { return false; }
  });
  const [witnessBusy, setWitnessBusy] = useState(false);
  const [witnessError, setWitnessError] = useState<string | null>(null);
  // W27.3 — the room and home pages' "Change" link lands on the device picker
  // (`#witness-devices`). The block renders after the devices load, so the
  // browser's own anchor jump has nothing to land on at first paint.
  const witnessBlockRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (witnessDevices.length > 0 && window.location.hash === '#witness-devices') {
      witnessBlockRef.current?.scrollIntoView({ block: 'start' });
    }
  }, [witnessDevices.length]);
  // v2.152.0 (P9b) — where each cabinet's scores go. The room list is the
  // player's own memberships; tournaments are fetched per room, on demand and
  // cached, so opening this page costs one request regardless of how many
  // rooms they belong to.
  const [witnessRooms, setWitnessRooms] = useState<{ id: string; name: string }[]>([]);
  const [witnessTournaments, setWitnessTournaments] =
    useState<Record<string, { id: string; name: string }[]>>({});
  const loadWitnessTournaments = useCallback(async (roomId: string) => {
    if (!roomId) return;
    try {
      const res = await roomFetch(`/api/rooms/${encodeURIComponent(roomId)}/tournaments`);
      if (!res.ok) return;
      const rows = await res.json();
      setWitnessTournaments(prev => ({
        ...prev,
        // W33 open-card rule: a FINISHED event takes no scores, so it is not a
        // target; a PAUSED rotation still does (pause only stops rotating).
        [roomId]: (Array.isArray(rows) ? rows : [])
          .filter((t: { event_finished_at?: string | null }) => !t.event_finished_at)
          .map((t: { id: string; name: string }) => ({ id: t.id, name: t.name })),
      }));
    } catch { /* the picker degrades to "any tournament in this room" */ }
  }, []);
  // State is set in the response callback, after the read answers (X8.2).
  const loadWitnessDevices = useCallback(async () => {
    if (!playerToken) return;
    await fetch('/api/me/witness/devices', { headers: { Authorization: `Bearer ${playerToken}` } }).then(async res => {
      // Coerced, not trusted: this state is now ITERATED (not just measured for
      // length), so a non-array body would take the whole page down rather than
      // render an empty list.
      const rows = res.ok ? await res.json() : [];
      const devices = Array.isArray(rows) ? rows : [];
      setWitnessDevices(devices);
      if (devices.length === 0) return;

      // The picker's two lists are loaded HERE, off the device fetch, rather
      // than from effects watching the device state — an effect that fires a
      // fetch which sets state that the effect depends on is the cascading
      // render this file's lint rule exists to prevent.
      try {
        const roomsRes = await fetch('/api/me/rooms', { headers: { Authorization: `Bearer ${playerToken}` } });
        if (roomsRes.ok) {
          const roomRows = await roomsRes.json();
          setWitnessRooms((Array.isArray(roomRows) ? roomRows : [])
            // `/api/me/rooms` returns `roomId`, NOT `id` (RoomForUser). Reading
            // the wrong field left every option with no `value`, at which point
            // the DOM falls back to the option's TEXT — so picking a room sent
            // its NAME as the room id and the server correctly answered "you
            // are not a member of that room". Filtering on a real id means a
            // future shape change shows an empty list rather than a valueless
            // option that silently submits its own label.
            .map((r: { roomId: string; name: string }) => ({ id: r.roomId, name: r.name }))
            .filter((r: { id: string; name: string }) => !!r.id));
        }
      } catch { /* the picker still shows the current designation */ }

      // Tournament lists for rooms a cabinet already points at, so the second
      // picker renders its current value on first paint rather than after a click.
      const designated = new Set(devices
        .map((d: { targetRoomId: string | null }) => d.targetRoomId)
        .filter((id: string | null): id is string => !!id));
      await Promise.all([...designated].map(roomId => loadWitnessTournaments(roomId)));
    }).catch(() => {
      setWitnessDevices([]);
    });
  }, [playerToken, loadWitnessTournaments]);
  const setWitnessTarget = useCallback(async (
    deviceId: string, patch: { roomId?: string | null; tournamentId?: string | null; globalOnly?: boolean; nowhere?: boolean },
  ) => {
    if (!playerToken) return;
    setWitnessBusy(true); setWitnessError(null);
    try {
      const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(deviceId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Could not save');
      await loadWitnessDevices();
    } catch (err) {
      setWitnessError((err as Error).message);
    } finally {
      setWitnessBusy(false);
    }
  }, [playerToken, loadWitnessDevices]);

  const [atgamesEmail, setAtgamesEmail] = useState('');
  const [atgamesPassword, setAtgamesPassword] = useState('');
  const [atgamesBusy, setAtgamesBusy] = useState(false);
  const [atgamesError, setAtgamesError] = useState<string | null>(null);
  const [atgamesNotice, setAtgamesNotice] = useState<string | null>(null);
  const [linksLoading, setLinksLoading] = useState(() => Boolean(playerToken) && !isGoogleIdentity);
  const [linkStarting, setLinkStarting] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [unlinkTarget, setUnlinkTarget] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState(false);

  // Notification preferences (independent fetch from the profile load)
  const [prefs, setPrefs] = useState<Record<string, boolean | number> | null>(null);
  const [draftPrefs, setDraftPrefs] = useState<Record<string, boolean | number> | null>(null);
  // v2.72.0 (Discord HQ) — the deliverability verdict + community-server
  // config that rides along with the prefs.
  const [notifSettings, setNotifSettings] = useState<NotificationSettings | null>(null);
  const [connectBusy, setConnectBusy] = useState(false);
  // v2.72.0 — the connect-flow outcome DiscordCallback bounced back with, read
  // from the URL as the page opens (X8.2; the effect below strips it).
  const [connectNotice, setConnectNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(readConnectOutcome);
  const [notifLoading, setNotifLoading] = useState(true);
  const [notifSaving, setNotifSaving] = useState(false);
  const [notifSaveError, setNotifSaveError] = useState<string | null>(null);
  const [notifSaved, setNotifSaved] = useState(false);

  // Browser push (S15): device-level subscription state. vapidKey null =
  // push not configured on this server → the whole sub-block stays hidden.
  const [vapidKey, setVapidKey] = useState<string | null>(null);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  // State is set in the promise callbacks, after the read answers (X8.2).
  const loadProfile = useCallback(async () => {
    if (!playerToken) return;
    await fetch('/api/users/me/profile', {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(async res => {
        if (res.ok) {
          const data = (await res.json()) as Profile;
          setProfile(data);
          setDraft(data.display_name ?? '');
        }
      })
      .catch(() => { /* network error — surface via empty state */ })
      .finally(() => setLoading(false));
  }, [playerToken]);

  useEffect(() => { loadProfile(); }, [loadProfile]);

  // C2 - My Tables summary: just the inventory count; the list lives on its own page.
  const [ownedTableCount, setOwnedTableCount] = useState<number | null>(null);
  useEffect(() => {
    if (!playerToken) return;
    let cancelled = false;
    fetch('/api/me/tables', { headers: { Authorization: `Bearer ${playerToken}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(body => { if (!cancelled && Array.isArray(body?.tables)) setOwnedTableCount(body.tables.length); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [playerToken]);

  const loadClaims = useCallback(async () => {
    if (!playerToken) return;
    await fetch('/api/users/me/identity/claims', {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(async res => { if (res.ok) setClaims(await res.json()); })
      .catch(() => { /* the card simply stays hidden */ });
  }, [playerToken]);

  useEffect(() => { loadClaims(); }, [loadClaims]);

  const submitClaim = async () => {
    if (!playerToken || !claimInput.trim()) return;
    setClaimBusy(true);
    setClaimMsg(null);
    try {
      const res = await fetch('/api/users/me/identity/claims', {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ iscoredUsername: claimInput.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setClaimInput('');
        setClaimMsg({
          ok: true,
          text: data.result === 'auto_approved'
            ? `Linked — that matched ${data.matchedOn}.`
            : data.result === 'already_yours'
              ? 'You already hold that name.'
              : 'Sent to a room admin for review.',
        });
        await loadClaims();
        await loadProfile();
      } else {
        setClaimMsg({ ok: false, text: data.error ?? 'Could not claim that name.' });
      }
    } catch {
      setClaimMsg({ ok: false, text: 'Network error.' });
    }
    setClaimBusy(false);
  };

  const releaseAlias = async (alias: string) => {
    if (!playerToken) return;
    setClaimBusy(true);
    setClaimMsg(null);
    try {
      const res = await fetch(`/api/users/me/identity/aliases/${encodeURIComponent(alias)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (res.ok) { await loadClaims(); await loadProfile(); }
      else setClaimMsg({ ok: false, text: 'Could not remove that name.' });
    } catch {
      setClaimMsg({ ok: false, text: 'Network error.' });
    }
    setClaimBusy(false);
  };

  // Only a Discord-identity (canonical) viewer can HAVE links pointing at
  // them in v1 — a google identity is always the link's provider side, never
  // its canonical side, so skip the fetch entirely for that case.
  // With nothing to fetch the section is not loading, from the render that
  // knows it (initial state above, and below on a change); the read sets
  // state in its promise callbacks (X8.2).
  const linksSkipped = !playerToken || isGoogleIdentity;
  const linksSkipChanged = useDepsChanged([playerToken, isGoogleIdentity]);
  if (linksSkipChanged && linksSkipped) setLinksLoading(false);
  const loadLinks = useCallback(async () => {
    if (!playerToken || isGoogleIdentity) return;
    await fetch('/api/auth/link/discord', {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(async res => {
        if (res.ok) {
          const data = await res.json();
          setLinks(data.links ?? []);
        }
      })
      .catch(() => { /* network error — section stays empty */ })
      .finally(() => setLinksLoading(false));
  }, [playerToken, isGoogleIdentity]);

  useEffect(() => { loadLinks(); void loadWitnessDevices(); }, [loadLinks, loadWitnessDevices]);


  // v2.46.0 (mirror-link contract) — Discord-identity viewer starts a
  // Discord->Google link. Deliberate near-duplicate of startDiscordLink
  // below (same precedent the original noted: mirrors ViewerAuthContext's
  // OAuth-URL construction rather than a shared helper), only the endpoint,
  // provider client-id lookup, authorize URL/scope, and redirect path differ.
  const startGoogleLink = async () => {
    if (!playerToken || linkStarting) return;
    setLinkStarting(true);
    setLinkError(null);
    try {
      const res = await fetch('/api/auth/link/google/start', {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLinkError(data.error ?? 'Could not start the link. Please try again.');
        setLinkStarting(false);
        return;
      }
      sessionStorage.setItem('arcaid_link_nonce', data.nonce);
      const clientRes = await fetch('/api/auth/google');
      const clientData = await clientRes.json();
      if (!clientData.clientId) {
        setLinkError('Google login is not configured on this server.');
        setLinkStarting(false);
        return;
      }
      const redirectUri = `${window.location.origin}/auth/google/callback`;
      const params = new URLSearchParams({
        client_id: clientData.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state: `link:${data.nonce}`,
        // Fix 3 (adversarial review) — force Google's account chooser on
        // link flows only. Without this, a browser already signed into a
        // single Google account skips the chooser and silently links
        // whichever account is active — easy to link the wrong one on a
        // shared/kiosk machine. Normal login (ViewerAuthContext.loginWithGoogle)
        // is unchanged.
        prompt: 'select_account',
      });
      window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    } catch {
      setLinkError('Network error. Please try again.');
      setLinkStarting(false);
    }
  };

  const startDiscordLink = async () => {
    if (!playerToken || linkStarting) return;
    setLinkStarting(true);
    setLinkError(null);
    try {
      const res = await fetch('/api/auth/link/discord/start', {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLinkError(data.error ?? 'Could not start the link. Please try again.');
        setLinkStarting(false);
        return;
      }
      // Mirrors ViewerAuthContext.loginWithDiscord's OAuth-URL construction
      // (deliberate near-duplicate, same precedent as GoogleCallback/
      // DiscordCallback) but with a `link:<nonce>` state instead of
      // `player:<slug>` — the nonce proves this same browser session started
      // the link when DiscordCallback posts it back explicitly.
      sessionStorage.setItem('arcaid_link_nonce', data.nonce);
      const clientRes = await fetch('/api/auth/discord');
      const clientData = await clientRes.json();
      if (!clientData.clientId) {
        setLinkError('Discord login is not configured on this server.');
        setLinkStarting(false);
        return;
      }
      const redirectUri = `${window.location.origin}/auth/discord/callback`;
      const params = new URLSearchParams({
        client_id: clientData.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'identify',
        state: `link:${data.nonce}`,
      });
      window.location.href = `https://discord.com/api/oauth2/authorize?${params}`;
    } catch {
      setLinkError('Network error. Please try again.');
      setLinkStarting(false);
    }
  };

  const confirmUnlink = async () => {
    if (!playerToken || !unlinkTarget) return;
    setUnlinking(true);
    try {
      const res = await fetch(`/api/auth/link/discord/${encodeURIComponent(unlinkTarget)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (res.ok) {
        setLinks(prev => (prev ?? []).filter(l => l.provider_user_id !== unlinkTarget));
      }
    } catch {
      // best-effort — the row stays listed, user can retry
    }
    setUnlinking(false);
    setUnlinkTarget(null);
  };

  // State is set in the promise callbacks, after the read answers (X8.2).
  const loadPrefs = useCallback(async () => {
    if (!playerToken) return;
    // v2.72.0 — /notification-settings supersedes /notification-preferences:
    // same prefs blob, plus the Discord DM deliverability verdict the status
    // line below needs. The old endpoint still exists for anything else
    // reading it; both write through the same server-side merge.
    await fetch('/api/me/notification-settings', {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(async res => {
        if (res.ok) {
          const data = (await res.json()) as NotificationSettings;
          setPrefs(data.prefs ?? {});
          setDraftPrefs(data.prefs ?? {});
          setNotifSettings(data);
        }
      })
      .catch(() => { /* network error — section stays empty */ })
      .finally(() => setNotifLoading(false));
  }, [playerToken]);

  useEffect(() => { loadPrefs(); }, [loadPrefs]);

  // v2.72.0 — the connect-flow outcome (shown by the initial state above) is
  // stripped from the URL so a refresh doesn't re-announce it.
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).get('connect')) return;
    window.history.replaceState({}, '', window.location.pathname);
    // Reload so the deliverability line reflects the new membership.
    loadPrefs();
  }, [loadPrefs]);

  // Start the connect flow: ask the server for an authorize URL, stash the
  // nonce so DiscordCallback can prove this tab started it, then redirect.
  const startConnect = async () => {
    if (!playerToken || connectBusy) return;
    setConnectBusy(true);
    setConnectNotice(null);
    try {
      const redirectUri = `${window.location.origin}/auth/discord/callback`;
      const res = await fetch(
        `/api/auth/discord/connect-notifications?redirectUri=${encodeURIComponent(redirectUri)}`,
        { headers: { Authorization: `Bearer ${playerToken}` } },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start the connection.');
      sessionStorage.setItem('arcaid_connect_nonce', data.nonce);
      sessionStorage.setItem('arcaid_connect_return', '/account/settings');
      window.location.href = data.authorizeUrl;
    } catch (e) {
      setConnectNotice({ kind: 'error', text: (e as Error).message || 'Could not start the connection.' });
      setConnectBusy(false);
    }
  };

  // Browser push: server VAPID config + this device's current subscription.
  useEffect(() => {
    fetch('/api/push/vapid-public-key')
      .then(r => (r.ok ? r.json() : { key: null }))
      .then(d => setVapidKey(d?.key ?? null))
      .catch(() => setVapidKey(null));
    if (!pushSupported) return;
    navigator.serviceWorker.ready
      .then(reg => reg.pushManager.getSubscription())
      .then(sub => {
        setPushSubscribed(!!sub);
        // Re-register the device's existing subscription under the CURRENT
        // account (the server upsert is endpoint-keyed). After an account
        // switch on a shared browser, the row would otherwise keep pointing
        // at the previous user — their alerts popping on this device, the
        // new user's never arriving, and unsubscribe deleting nothing.
        const keys = sub?.toJSON().keys;
        if (sub && keys?.p256dh && keys?.auth && playerToken) {
          fetch('/api/me/push-subscriptions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
          }).catch(() => {});
        }
      })
      .catch(() => {});
  }, [pushSupported, playerToken]);

  // Debounced availability check. Idle (nothing new to check) or checking is
  // set in the render that changes the name, the answer when it lands (X8.2).
  const nameChanged = useDepsChanged([draft, playerToken, profile?.display_name]);
  if (nameChanged && playerToken) {
    const trimmed = draft.trim();
    setAvailability(trimmed === '' || trimmed === (profile?.display_name ?? '') ? { status: 'idle' } : { status: 'checking' });
  }
  useEffect(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    if (!playerToken) return;
    const trimmed = draft.trim();
    if (trimmed === '' || trimmed === (profile?.display_name ?? '')) return;
    debounceRef.current = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/users/me/profile/check-display-name?name=${encodeURIComponent(trimmed)}`,
          { headers: { Authorization: `Bearer ${playerToken}` } },
        );
        if (!res.ok) {
          setAvailability({ status: 'idle' });
          return;
        }
        const data = await res.json();
        if (data.available) setAvailability({ status: 'available' });
        else setAvailability({ status: 'unavailable', reason: data.reason || 'taken_display' });
      } catch {
        setAvailability({ status: 'idle' });
      }
    }, 350);
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [draft, playerToken, profile?.display_name]);

  const save = async () => {
    if (!playerToken) return;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);
    try {
      const trimmed = draft.trim();
      const body = JSON.stringify({ display_name: trimmed === '' ? null : trimmed });
      const res = await fetch('/api/users/me/profile', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
        body,
      });
      if (res.ok) {
        const data = await res.json();
        setProfile(p => (p ? { ...p, display_name: data.display_name } : p));
        setSaveSuccess(true);
        window.setTimeout(() => setSaveSuccess(false), 2200);
      } else if (res.status === 409) {
        const data = await res.json().catch(() => ({}));
        setSaveError(REASON_COPY[data.reason] ?? data.error ?? 'That display name is not available.');
      } else {
        const data = await res.json().catch(() => ({}));
        setSaveError(data.error ?? 'Failed to save.');
      }
    } catch {
      setSaveError('Network error.');
    }
    setSaving(false);
  };

  /**
   * Persist the avatar source. The server re-derives the effective avatar, so
   * the response is authoritative — we fold it back in rather than guessing,
   * which keeps the picker honest if the chosen provider turns out to have
   * nothing stored.
   */
  const saveAvatarPreference = async (preference: AvatarProvider) => {
    if (!playerToken) return;
    setAvatarSaving(true);
    setAvatarError(null);
    try {
      const res = await fetch('/api/users/me/avatar-preference', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ preference }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const effectiveUrl = data.avatar_effective === 'google'
          ? (data.avatar_google_url ?? null)
          : null;
        setProfile(p => (p ? {
          ...p,
          avatar_preference: data.avatar_preference ?? null,
          avatar_effective: data.avatar_effective ?? null,
          // Keep the header avatar in step with the choice without a refetch.
          avatar_url: effectiveUrl,
        } : p));
        // The nav renders the CACHED login avatar, not user_profiles — without
        // this the change was invisible everywhere outside this page until the
        // token refreshed (owner field report, 2026-08-18).
        setViewerAvatar(
          resolveAvatarUrl(profile?.discord_user_id ?? discordUser?.discordId, effectiveUrl ?? data.avatar_discord_hash ?? null),
        );
        // There is no Save button here — the choice applies on click — so say
        // so, or it reads as nothing having happened.
        setAvatarSaved(true);
        window.setTimeout(() => setAvatarSaved(false), 2200);
      } else {
        setAvatarError(data.error ?? 'Failed to save.');
      }
    } catch {
      setAvatarError('Network error.');
    }
    setAvatarSaving(false);
  };

  const toggle = (key: string) => {
    setDraftPrefs(p => ({ ...(p ?? {}), [key]: !(p?.[key] === true) }));
    setNotifSaveError(null);
    setNotifSaved(false);
  };

  const setReminderHours = (hours: number) => {
    setDraftPrefs(p => ({ ...(p ?? {}), playReminderHours: hours }));
    setNotifSaveError(null);
    setNotifSaved(false);
  };

  const notifDirty = !!prefs && !!draftPrefs && JSON.stringify(prefs) !== JSON.stringify(draftPrefs);

  const savePrefs = async () => {
    if (!playerToken || !draftPrefs) return;
    setNotifSaving(true);
    setNotifSaveError(null);
    setNotifSaved(false);
    try {
      const res = await fetch('/api/me/notification-settings', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefs: draftPrefs }),
      });
      if (res.ok) {
        const data = (await res.json()) as NotificationSettings;
        setPrefs(data.prefs ?? {});
        setDraftPrefs(data.prefs ?? {});
        setNotifSettings(data);
        setNotifSaved(true);
        window.setTimeout(() => setNotifSaved(false), 2200);
      } else {
        const d = await res.json().catch(() => ({}));
        setNotifSaveError(d.error ?? 'Failed to save.');
      }
    } catch {
      setNotifSaveError('Network error.');
    }
    setNotifSaving(false);
  };

  // Browser push: subscribe/unsubscribe THIS device. Subscribing also flips
  // the server-side webPush channel flag (merged into notification_prefs by
  // POST /me/push-subscriptions); we mirror it into local prefs state so a
  // later Save of the draft can't clobber it.
  const togglePush = async () => {
    if (!playerToken || !vapidKey || pushBusy) return;
    setPushBusy(true);
    setPushError(null);
    try {
      const reg = await navigator.serviceWorker.ready;
      if (pushSubscribed) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await fetch('/api/me/push-subscriptions', {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          }).catch(() => {});
          await sub.unsubscribe().catch(() => {});
        }
        setPushSubscribed(false);
      } else {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          setPushError(
            permission === 'denied'
              ? 'Notifications are blocked for this site. Enable them in your browser settings, then try again.'
              : 'Notification permission was not granted.'
          );
          return;
        }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey),
        });
        const keys = sub.toJSON().keys;
        if (!keys?.p256dh || !keys?.auth) {
          await sub.unsubscribe().catch(() => {});
          throw new Error('Browser returned an incomplete subscription.');
        }
        const res = await fetch('/api/me/push-subscriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
        });
        if (!res.ok) {
          await sub.unsubscribe().catch(() => {});
          throw new Error('The server rejected the subscription.');
        }
        setPrefs(p => ({ ...(p ?? {}), webPush: true }));
        setDraftPrefs(p => ({ ...(p ?? {}), webPush: true }));
        setPushSubscribed(true);
      }
    } catch (e) {
      // v2.37.0 — Brave's push relay silently rejects subscribe() even with
      // permission already granted; append a Brave-aware hint for that
      // failure class rather than leaving the user with a bare AbortError.
      setPushError(buildPushErrorMessage(e, Notification.permission));
    } finally {
      setPushBusy(false);
    }
  };

  const closeDeleteModal = () => {
    if (deleting) return;
    setShowDeleteModal(false);
    setConfirmText('');
    setDeleteError(null);
  };

  const deleteAccount = async () => {
    // Raw fetch with the PLAYER token on purpose: lib/api.ts authenticates with
    // the admin token and, on 401, refreshes the admin session and redirects to
    // /login — the wrong realm for a Discord player. See ViewerAuthContext.
    if (!playerToken || confirmText.trim() !== 'DELETE') return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch('/api/me/account', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (res.ok) {
        // Sessions are revoked server-side; drop the local player session + the
        // device anon id, then leave the (now anonymized) account behind.
        logoutPlayer();
        localStorage.removeItem('arcaid_anon_id');
        navigate('/');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        setDeleteError(
          data.error ??
            'You are the only super admin. Transfer that role before deleting your account.',
        );
      } else if (res.status === 401) {
        setDeleteError('Your session expired. Please log in again.');
      } else {
        setDeleteError(data.error ?? 'Could not delete your account. Please try again.');
      }
    } catch {
      setDeleteError('Network error. Please try again.');
    }
    setDeleting(false);
  };

  // G20 - the whole page wears the Arcaid look (it was only the Witness devices
  // section, W105): `ArcaidPage` loads the kit stylesheets while it is mounted,
  // signed in or out.
  if (!discordUser) {
    return (
      <ArcaidPage title="Account Settings" bare>
        <div className="text-center px-6">
          <UserIcon size={40} className="text-muted/30 mx-auto mb-3" />
          <p className="text-muted mb-4">Log in to manage your account.</p>
          <LoginButtons
            /* The hash comes back too: a link to one section (#standings-profile) still lands there. */
            onDiscordLogin={() => loginWithDiscord('__account__', `/account/settings${window.location.hash}`)}
            onGoogleLogin={() => loginWithGoogle('__account__', `/account/settings${window.location.hash}`)}
            className="justify-center"
          />
        </div>
      </ArcaidPage>
    );
  }

  const avatarUrl = resolveAvatarUrl(profile?.discord_user_id, profile?.avatar_url ?? profile?.avatar_hash ?? null);
  // Only offer the picker when there is a genuine choice to make.
  const hasAvatarChoice = !!profile?.avatar_discord_hash && !!profile?.avatar_google_url;

  const draftTrimmed = draft.trim();
  const isUnchanged = draftTrimmed === (profile?.display_name ?? '');
  const canSubmit = !saving && !isUnchanged && (draftTrimmed === '' || availability.status === 'available');

  return (
    // G20 - the settings are five GROUPS (`SETTINGS_GROUPS`), each in its own
    // colour, with the jump list beside them on a wide screen. The shell (the
    // Arcaid look, the header, the width, the carpet) is `ArcaidPage`; the
    // delete dialog is one of its overlays so it keeps the island's tokens.
    <ArcaidPage
      title="Account Settings"
      jump={Object.values(SETTINGS_GROUPS)}
      overlays={showDeleteModal && (
        <Dialog
          open
          onOpenChange={o => { if (!o) closeDeleteModal(); }}
          tone="red"
          label="Delete account"
          title="Delete your account?"
          sheet
          initialFocusRef={deleteConfirmRef}
          footer={(
            <>
              <Button variant="secondary" onClick={closeDeleteModal} disabled={deleting}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={deleteAccount}
                disabled={deleting || confirmText.trim() !== 'DELETE'}
              >
                {deleting ? 'Deleting…' : <><Trash2 size={14} /> Delete account</>}
              </Button>
            </>
          )}
        >
          <p className="text-sm text-muted mb-3">
            This permanently removes your profile, avatar, display name, proof photos,
            comments, ratings, friends, queued picks and paired devices, and unlinks your logins.
            Your scores stay on the leaderboards under the name you played as. This can't be undone.
          </p>
          <TextInput
            ref={deleteConfirmRef}
            id="delete-confirm"
            label={<>Type <span className="font-mono font-semibold text-primary">DELETE</span> to confirm.</>}
            value={confirmText}
            onChange={e => { setConfirmText(e.target.value); setDeleteError(null); }}
            placeholder="DELETE"
            autoComplete="off"
          />
          {deleteError && (
            <p className="mt-2 text-xs ink-danger inline-flex items-center gap-1">
              <AlertCircle size={12} /> {deleteError}
            </p>
          )}
        </Dialog>
      )}
    >
            <PanelGroup {...SETTINGS_GROUPS.personal}>
              {/* v2.130.0 — Appearance is deliberately the FIRST panel and sits
                  OUTSIDE the `loading` gate: it is a local preference that applies
                  instantly, so it must not wait on the profile fetch.
                  v2.132.0 — the personal theme, reachable without being inside a
                  game room. Same component and same write as the Display settings
                  sheet's "My theme"; deliberately SECOND, because Appearance above
                  still has the last word on light vs dark. */}
              <Panel title="Appearance">
                <AppearanceControl />
                <p className="text-xs text-faint mt-2">
                  Auto follows each room&rsquo;s theme and your device setting on global pages.
                </p>
                <h4 className="text-sm font-medium mt-5 mb-2">My theme</h4>
                <ThemePicker
                  value={personalTheme}
                  onChange={setPersonalTheme}
                  nullLabel={"Use each room's default"}
                  aria-label="My theme"
                  data-testid="personal-theme-picker"
                  className="w-full max-w-sm px-3 py-2 bg-raised border border-border rounded text-primary text-sm"
                />
                <p className="text-xs text-faint mt-2">
                  Applies to every game room and your admin pages. Appearance (above) still wins on
                  light/dark.
                </p>
                {/* G29 (v2.264.0): the viewer's carpet floor behind themed
                    pages. This page's own carpet never changes with it. */}
                <MyFloorToggle look="account" className="mt-3 max-w-sm" />
                <p className="text-xs text-faint mt-2">
                  This page keeps its own look, so a change here shows on the rest of Arcaid.
                </p>
              </Panel>

              {loading ? (
                <p className="text-sm text-muted">Loading…</p>
              ) : (
            <Panel title="Profile">
              <p className="text-xs text-muted mb-4">
                Your display name appears on every leaderboard, announcement, and notification across Arcaid.
              </p>
              <div className="flex items-center gap-4">
              {avatarUrl ? (
                <img
                  src={avatarUrl}
                  alt=""
                  className="w-16 h-16 shrink-0 rounded-full border border-border"
                />
              ) : (
                <div className="w-16 h-16 shrink-0 rounded-full bg-neon-cyan/20 border border-border flex items-center justify-center text-xl font-bold text-neon-cyan">
                  {(profile?.display_name ?? discordUser.username).charAt(0).toUpperCase()}
                </div>
              )}
              <div>
                <p className="text-base font-medium">{profile?.display_name ?? discordUser.username}</p>
                <p className="text-xs text-faint">
                  {hasAvatarChoice
                    ? 'Choose which linked account supplies your picture.'
                    : 'Your picture comes from the account you signed in with.'}
                </p>
              </div>
              </div>

            {/* Avatar source picker — only worth showing when the user actually
                has more than one to choose from. Before this existed, a user
                linked to both providers always got their Google picture and had
                no way to get their Discord avatar back. */}
            {hasAvatarChoice && (
              <div className="mt-5">
                <p className="block text-sm font-medium mb-1.5">Profile picture</p>
                <div className="flex flex-wrap gap-3">
                  {([
                    { key: 'discord' as const, label: 'Discord', src: resolveAvatarUrl(profile?.discord_user_id, profile?.avatar_discord_hash ?? null) },
                    { key: 'google' as const, label: 'Google', src: profile?.avatar_google_url ?? null },
                  ]).filter(o => !!o.src).map(option => {
                    const selected = (profile?.avatar_effective ?? null) === option.key;
                    return (
                      <button
                        key={option.key}
                        type="button"
                        onClick={() => saveAvatarPreference(option.key)}
                        disabled={avatarSaving}
                        aria-pressed={selected}
                        className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border transition-colors cursor-pointer disabled:cursor-default ${
                          selected
                            ? 'bg-neon-cyan/15 border-neon-cyan/50 text-neon-cyan'
                            : 'border-border text-muted hover:text-primary hover:border-border/80'
                        }`}
                      >
                        <img src={option.src!} alt="" className="w-8 h-8 rounded-full border border-border" />
                        <span className="text-sm font-medium">{option.label}</span>
                      </button>
                    );
                  })}
                </div>
                {avatarError && <p className="mt-2 text-xs text-neon-red">{avatarError}</p>}
                {avatarSaved && !avatarError && <p className="mt-2 text-xs text-neon-green">Saved — this is your picture everywhere on Arcaid.</p>}
                {!avatarSaved && !avatarError && (
                  <p className="mt-2 text-xs text-faint">Applies as soon as you pick one — there's nothing to save.</p>
                )}
              </div>
            )}

            <div className="mt-5">
              <label htmlFor="display-name" className="block text-sm font-medium mb-1.5">
                Display name
              </label>
              <input
                id="display-name"
                type="text"
                value={draft}
                onChange={(e) => { setDraft(e.target.value); setSaveError(null); setSaveSuccess(false); }}
                maxLength={32}
                placeholder="Pick a name (2–32 characters)"
                className="w-full bg-surface border border-border rounded px-3 py-2 text-sm text-primary placeholder-faint focus:border-neon-cyan focus:outline-none"
              />
              <div className="mt-1.5 min-h-[1.25rem] text-xs">
                {availability.status === 'checking' && <span className="text-muted">Checking…</span>}
                {availability.status === 'available' && (
                  <span className="text-emerald-400 inline-flex items-center gap-1">
                    <CheckCircle2 size={12} /> Available
                  </span>
                )}
                {availability.status === 'unavailable' && (
                  <span className="text-amber-400 inline-flex items-center gap-1">
                    <AlertCircle size={12} /> {REASON_COPY[availability.reason] ?? 'Not available.'}
                  </span>
                )}
              </div>
              {saveError && (
                <p className="mt-2 text-xs text-rose-400 inline-flex items-center gap-1">
                  <AlertCircle size={12} /> {saveError}
                </p>
              )}
              {saveSuccess && (
                <p className="mt-2 text-xs text-emerald-400 inline-flex items-center gap-1">
                  <CheckCircle2 size={12} /> Saved.
                </p>
              )}
              <div className="mt-3 flex items-center gap-2">
                <Button onClick={save} disabled={!canSubmit}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
                {profile?.display_name && (
                  <Button variant="secondary" onClick={() => { setDraft(''); }} disabled={saving}>
                    Clear
                  </Button>
                )}
              </div>
            </div>
            </Panel>
              )}
            </PanelGroup>

            {!loading && (
              <>
            <PanelGroup {...SETTINGS_GROUPS.scores}>
            <GlobalSharingSection />
            <RecapPrivacySection />
            <StandingsProfileSection />

            <Panel title="Linked iScored aliases">
              <p className="text-xs text-muted mb-3">
                Scores submitted under any of these names count for you on every leaderboard.
                You can hold up to {claims?.maxAliases ?? 3}.
              </p>

              {claims && claims.aliases.length > 0 ? (
                <ul className="space-y-1">
                  {claims.aliases.map(alias => (
                    <li
                      key={alias}
                      className="flex items-center justify-between gap-3 text-sm font-mono text-primary bg-surface border border-border rounded px-3 py-1.5"
                    >
                      <span className="truncate">{alias}</span>
                      <button
                        onClick={() => releaseAlias(alias)}
                        disabled={claimBusy}
                        className="shrink-0 text-xs font-sans text-faint hover:text-neon-red cursor-pointer disabled:cursor-default bg-transparent border-none"
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted">
                  No aliases yet. If you have posted scores on iScored under a different name, claim it below.
                </p>
              )}

              {claims && claims.pending.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {claims.pending.map(p => (
                    <li
                      key={p.id}
                      className="text-xs text-primary bg-neon-amber/10 border border-neon-amber/40 rounded px-3 py-1.5"
                    >
                      <span className="font-mono">{p.iscored_username}</span> — awaiting review
                      {p.room_name ? ` by a ${p.room_name} admin` : ''}.
                    </li>
                  ))}
                </ul>
              )}

              {/* Claiming is guarded: an exact (case-insensitive) match against a
                  name you already answer to is granted straight away; anything
                  else goes to a room admin. Before this existed, /map-user let
                  anyone self-claim any unclaimed name with no check at all. */}
              {claims && claims.aliasCount < claims.maxAliases && (
                <div className="mt-3">
                  <label htmlFor="claim-name" className="block text-xs text-muted mb-1">
                    Claim an iScored name
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="claim-name"
                      value={claimInput}
                      onChange={e => { setClaimInput(e.target.value); setClaimMsg(null); }}
                      placeholder="Name exactly as it appears on iScored"
                      className="flex-1 min-w-0 px-3 py-1.5 rounded bg-surface border border-border text-sm text-primary"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={submitClaim}
                      disabled={claimBusy || !claimInput.trim()}
                      className="shrink-0"
                    >
                      Claim
                    </Button>
                  </div>
                  {claimMsg && (
                    <p className={`mt-2 text-xs ${claimMsg.ok ? 'text-neon-green' : 'text-neon-red'}`}>
                      {claimMsg.text}
                    </p>
                  )}
                  <p className="mt-1 text-xs text-faint">
                    Names that match your account are linked immediately. Anything else is reviewed by a room admin.
                  </p>
                </div>
              )}
            </Panel>

            {/* C2 - My Tables. Count only; managing the inventory is its own page. */}
            <Panel title="My Tables" testId="my-tables-summary">
              <p className="text-xs text-muted mb-2">
                {ownedTableCount === null
                  ? 'Mark the tables you own. Only a count is ever shown to others.'
                  : `${ownedTableCount} table${ownedTableCount === 1 ? '' : 's'} in your inventory`}
              </p>
              <Link to="/account/tables" className="text-sm text-neon-cyan hover:underline">
                Manage my tables -&gt;
              </Link>
            </Panel>

            {/* Last, because it renders nothing for a player who never started one. */}
            <ThrowdownsSection />
            </PanelGroup>

            <PanelGroup {...SETTINGS_GROUPS.devices}>
            <Panel title="Connected accounts">
              {isGoogleIdentity ? (
                <>
                  <p className="text-xs text-muted mb-3">
                    You're signed in with Google. Link a Discord account to get DM
                    notifications and tournament picks — both logins will work for the
                    same account afterward.
                  </p>
                  {linkError && (
                    <p className="mb-2 text-xs text-rose-400 inline-flex items-center gap-1">
                      <AlertCircle size={12} /> {linkError}
                    </p>
                  )}
                  <Button onClick={startDiscordLink} disabled={linkStarting}>
                    <Link2 size={14} /> {linkStarting ? 'Redirecting…' : 'Link Discord account'}
                  </Button>
                </>
              ) : (
                <>
                  <p className="text-xs text-muted mb-3">
                    Link a Google account so you can log in with either. Your Discord
                    login stays the source of truth for DMs and tournament picks.
                  </p>
                  {linkError && (
                    <p className="mb-2 text-xs text-rose-400 inline-flex items-center gap-1">
                      <AlertCircle size={12} /> {linkError}
                    </p>
                  )}
                  <Button onClick={startGoogleLink} disabled={linkStarting} className="mb-3">
                    <Link2 size={14} /> {linkStarting ? 'Redirecting…' : 'Link Google account'}
                  </Button>
                  {linksLoading ? (
                    <p className="text-sm text-muted">Loading…</p>
                  ) : links && links.some(l => !l.provider_user_id.startsWith('atgames:')) ? (
                    <ul className="space-y-2">
                      {/* google:* rows only — atgames:* rows render in their own
                          block below, whose unlink also re-anonymises scores
                          (the generic delete here would not). */}
                      {links.filter(l => !l.provider_user_id.startsWith('atgames:')).map(l => (
                        <li
                          key={l.provider_user_id}
                          className="flex items-center justify-between gap-3 text-sm bg-surface border border-border rounded px-3 py-2"
                        >
                          <span className="text-sm text-muted truncate">{linkLabel('Google account', l.created_at)}</span>
                          {unlinkTarget === l.provider_user_id ? (
                            <span className="flex items-center gap-2 shrink-0">
                              <span className="text-[11px] text-muted hidden sm:inline">
                                Google login becomes separate.
                              </span>
                              <Button variant="danger" size="xs" onClick={confirmUnlink} disabled={unlinking}>
                                {unlinking ? '…' : 'Confirm unlink'}
                              </Button>
                              <Button variant="secondary" size="xs" onClick={() => setUnlinkTarget(null)} disabled={unlinking}>
                                Cancel
                              </Button>
                            </span>
                          ) : (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => setUnlinkTarget(l.provider_user_id)}
                              className="shrink-0"
                            >
                              <Unlink size={12} /> Unlink
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted">No linked Google accounts.</p>
                  )}
                </>
              )}
            </Panel>

              {/* v2.141.0 — AtGames cabinet account. Unlike Google/Discord this
                  is not a login method: it exists so scores Arcaid pulls off an
                  AtGames tournament land on YOUR account instead of an
                  anonymous AtGames handle. */}
              <Panel title="AtGames cabinet account">
                {(() => {
                  const atgamesLinks = (links ?? []).filter(l => l.provider_user_id.startsWith('atgames:'));
                  if (atgamesLinks.length > 0) {
                    return (
                      <>
                        <p className="text-xs text-muted mb-2">
                          Linked — tournament scores from your cabinet count for you automatically.
                        </p>
                        <ul className="space-y-2 mb-2">
                          {atgamesLinks.map(l => (
                            <li key={l.provider_user_id} className="flex items-center justify-between gap-3 text-sm bg-surface border border-border rounded px-3 py-2">
                              <span className="text-sm text-muted truncate">{linkLabel('AtGames account', l.created_at)}</span>
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={atgamesBusy}
                                onClick={async () => {
                                  setAtgamesBusy(true); setAtgamesError(null);
                                  try {
                                    const res = await fetch('/api/auth/link/atgames', {
                                      method: 'DELETE',
                                      headers: { Authorization: `Bearer ${playerToken}` },
                                    });
                                    if (!res.ok) throw new Error((await res.json()).error || 'Could not unlink');
                                    setAtgamesNotice('AtGames account unlinked. Its scores return to the AtGames name.');
                                    await loadLinks();
                                  } catch (err) {
                                    setAtgamesError((err as Error).message);
                                  } finally {
                                    setAtgamesBusy(false);
                                  }
                                }}
                                className="shrink-0"
                              >
                                <Unlink size={12} /> Unlink
                              </Button>
                            </li>
                          ))}
                        </ul>
                        {atgamesNotice && <p className="text-xs text-neon-cyan">{atgamesNotice}</p>}
                        {atgamesError && (
                          <p className="text-xs text-rose-400 inline-flex items-center gap-1"><AlertCircle size={12} /> {atgamesError}</p>
                        )}
                      </>
                    );
                  }
                  return (
                    <>
                      <p className="text-xs text-muted mb-3">
                        Link your AtGames account and tournament scores from your cabinet count for
                        you automatically. You sign in ONCE to prove it's yours — Arcaid keeps only
                        the account link, never your AtGames password.
                      </p>
                      <div className="flex flex-col sm:flex-row gap-2 mb-2">
                        <input
                          type="email" placeholder="AtGames email" value={atgamesEmail}
                          onChange={e => setAtgamesEmail(e.target.value)}
                          autoComplete="off"
                          className="flex-1 px-3 py-2 bg-surface border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan"
                        />
                        <input
                          type="password" placeholder="AtGames password" value={atgamesPassword}
                          onChange={e => setAtgamesPassword(e.target.value)}
                          autoComplete="new-password"
                          className="flex-1 px-3 py-2 bg-surface border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan"
                        />
                        <Button
                          disabled={atgamesBusy || !atgamesEmail.trim() || !atgamesPassword}
                          onClick={async () => {
                            setAtgamesBusy(true); setAtgamesError(null); setAtgamesNotice(null);
                            try {
                              const res = await fetch('/api/auth/link/atgames', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
                                body: JSON.stringify({ email: atgamesEmail.trim(), password: atgamesPassword }),
                              });
                              const data = await res.json();
                              if (!res.ok) throw new Error(data.error || 'Could not link the AtGames account');
                              // The password's job is done the moment the link
                              // exists — clear it from the DOM immediately.
                              setAtgamesEmail(''); setAtgamesPassword('');
                              setAtgamesNotice(
                                data.rowsAttributed > 0
                                  ? `Linked! ${data.rowsAttributed} of your past tournament score${data.rowsAttributed === 1 ? '' : 's'} now count for you.`
                                  : 'Linked! Your cabinet scores will count for you from here on.',
                              );
                              await loadLinks();
                            } catch (err) {
                              setAtgamesError((err as Error).message);
                            } finally {
                              setAtgamesBusy(false);
                            }
                          }}
                          className="whitespace-nowrap"
                        >{atgamesBusy ? 'Linking…' : 'Link AtGames'}</Button>
                      </div>
                      {atgamesNotice && <p className="text-xs text-neon-cyan">{atgamesNotice}</p>}
                      {atgamesError && (
                        <p className="text-xs text-rose-400 inline-flex items-center gap-1"><AlertCircle size={12} /> {atgamesError}</p>
                      )}
                    </>
                  );
                })()}
              </Panel>

              {/* Full width - your devices on the left, where their plays went
                  on the right (stacked on a phone). */}
              {/* v2.142.0 (P8) — Arcaid Witness cabinet pairing. Not a login
                  and not the AtGames account link above: this pairs the
                  on-device Witness app so it can report table LAUNCH times
                  (the anti-gear-up signal). Player mints a code here, types it
                  into the app on the cabinet. */}
              {/* W105 (v2.251.0) - the panel carries the Arcaid Witness identity
                  (badge, kit panel, kit status colours). G20: the whole page
                  now wears the kit, so the dark defaults and the token mapping
                  (`sb-theme-scope aw-island`) come from the page root. */}
              <Panel
                wide
                id="witness-devices"
                panelRef={witnessBlockRef}
                testId="witness-section"
                title={<>
                  <img src={AW_BADGE_SRC} srcSet={AW_BADGE_SRCSET} alt="" aria-hidden="true" className="h-8 w-8 shrink-0" />
                  Arcaid Witness devices
                </>}
              >
                <div className={witnessDevices.length > 0 ? 'lg:grid lg:grid-cols-2 lg:gap-x-10 lg:items-start' : 'max-w-3xl'}>
                <div className="min-w-0">
                {/* W131.4 (ADR 0045): plays to move between players on a shared device. */}
                <WitnessMoveRequests playerToken={playerToken} reloadKey={moveRequestsVersion} />
                <p className="text-xs text-muted mb-3">
                  Pair Arcaid Witness on your cabinet, or the Castcade companion on your Windows VPX PC,
                  so your tournament scores are backed by when you actually started each table. Get a
                  code here, then enter it in Arcaid Witness on the cabinet or in Castcade on the PC.
                </p>
                <WitnessKitDownload playerToken={playerToken} />
                {witnessCode ? (
                  <div className="mb-3 p-3 rounded border border-neon-cyan/40 bg-neon-cyan/10">
                    <p className="text-xs text-muted mb-1">Enter this code in Arcaid Witness on your cabinet, or in Castcade on your PC (expires in ~10 min):</p>
                    <p className="font-mono text-2xl font-bold tracking-[0.3em] text-neon-cyan">{witnessCode}</p>
                  </div>
                ) : null}
                <Button
                  disabled={witnessBusy}
                  onClick={async () => {
                    setWitnessBusy(true); setWitnessError(null);
                    try {
                      const res = await fetch('/api/me/witness/pairing-code', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
                      });
                      const data = await res.json();
                      if (!res.ok) throw new Error(data.error || 'Could not create a pairing code');
                      setWitnessCode(data.code);
                    } catch (err) {
                      setWitnessError((err as Error).message);
                    } finally {
                      setWitnessBusy(false);
                    }
                  }}
                  className="mb-3"
                >
                  <Link2 size={14} /> {witnessBusy ? 'Working…' : witnessCode ? 'New code' : 'Pair a device'}
                </Button>
                <p className="mb-3 text-xs text-muted">
                  On Arcaid Witness 1.1.1 or newer, scan the code on the cabinet screen with your phone instead.
                </p>
                {witnessError && (
                  <p className="mb-2 text-xs text-rose-400 inline-flex items-center gap-1"><AlertCircle size={12} /> {witnessError}</p>
                )}
                {/* v2.175.0 (W37, ADR 0033) — tell players their devices were moved. */}
                {witnessDevices.length > 0 && !w37NoticeHidden && (
                  <div className="mb-2 text-xs text-muted border border-neon-cyan/30 bg-neon-cyan/5 rounded px-3 py-2 flex items-start gap-2" role="status">
                    <span className="flex-1">
                      New: joining a room now enters you in its tournaments, so every device was switched to
                      {' '}<strong>All my rooms</strong>. Pick one room, or Global Scoreboard only, if you want to narrow it.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setW37NoticeHidden(true);
                        try { localStorage.setItem('arcaid_w37_all_rooms_notice', '1'); } catch { /* per-viewer convenience only */ }
                      }}
                      className="text-faint hover:text-primary cursor-pointer shrink-0"
                      aria-label="Dismiss"
                    >Got it</button>
                  </div>
                )}
                {witnessDevices.length > 0 ? (
                  <ul className="space-y-2">
                    {witnessDevices.map(d => (
                      <li key={d.atgamesUniqueId} className="text-sm bg-surface border border-border rounded px-3 py-2">
                        <div className="flex items-center justify-between gap-3">
                        <span className="min-w-0 truncate">
                          <span className="text-primary">{d.atgamesUsername || (d.deviceType === 'desktop' ? 'PC' : 'Cabinet')}</span>
                          {/* Cabinet vs PC — the one visible trace of
                              `device_type` (the wire value stays 'desktop').
                              Same chip style as the alert channel tags below. */}
                          <span className="px-1.5 py-px rounded text-[10px] border border-border text-faint ml-2">
                            {d.deviceType === 'desktop' ? 'PC' : 'Cabinet'}
                          </span>
                          <span className="font-mono text-xs text-muted ml-2">{d.atgamesUniqueId.slice(0, 8)}…</span>
                          {d.lastSeenAt && <span className="text-xs text-faint ml-2">last seen {new Date(d.lastSeenAt).toLocaleDateString()}</span>}
                        </span>
                        {/* W131.3: only an owner unpairs; a player leaves from People on this device. */}
                        {d.role !== 'player' && (
                        <Button
                          variant="secondary"
                          size="xs"
                          disabled={witnessBusy}
                          onClick={async () => {
                            setWitnessBusy(true); setWitnessError(null);
                            try {
                              const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(d.atgamesUniqueId)}`, {
                                method: 'DELETE', headers: { Authorization: `Bearer ${playerToken}` },
                              });
                              if (!res.ok) throw new Error((await res.json()).error || 'Could not unpair');
                              await loadWitnessDevices();
                            } catch (err) {
                              setWitnessError((err as Error).message);
                            } finally {
                              setWitnessBusy(false);
                            }
                          }}
                          className="shrink-0"
                        >
                          <Unlink size={12} /> Unpair
                        </Button>
                        )}
                        </div>
                        <p className="mt-1" title={d.appVersionAt ? `Reported ${new Date(d.appVersionAt.replace(' ', 'T') + 'Z').toLocaleString()}` : undefined}>
                          <WitnessBuildChip version={d.testBuilds && d.appVersion && d.appBuild ? `${d.appVersion} build ${d.appBuild}` : d.appVersion} />
                          <WitnessModelLabel model={d.deviceModel} modelName={d.deviceModelName} className="ml-2" />
                        </p>
                        <WitnessDeviceHealth device={d} />
                        {/* W131.3 (ADR 0045): who is on the device and who is playing. */}
                        <WitnessDevicePeople device={d} playerToken={playerToken} onChanged={() => void loadWitnessDevices()} />
                        {(d.playerCount ?? 1) > 1 && (
                          <WitnessDevicePlays
                            deviceId={d.atgamesUniqueId}
                            deviceType={d.deviceType}
                            playerToken={playerToken}
                            onMoveRequested={() => setMoveRequestsVersion(v => v + 1)}
                          />
                        )}
                        {/* Logs and update switches are the device's, so an owner's (W131.1). */}
                        {d.role !== 'player' && (
                          <WitnessDeviceSupport device={d} playerToken={playerToken} onChanged={() => void loadWitnessDevices()} />
                        )}

                        {/* Where this device's scores go. v2.175.0 (W37, ADR 0033):
                            room membership is tournament entry, so "All my rooms" is
                            the default; one room / one tournament narrow it (never
                            needed to count) and "Global Scoreboard only" opts out.
                            W136 (ADR 0048): "Nowhere" records nothing at all. */}
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted">Send scores to</span>
                          <select
                            value={d.nowhere ? '__nowhere__' : d.targetRoomId ?? (d.globalOnly ? '__global__' : '__all__')}
                            disabled={witnessBusy}
                            onChange={e => {
                              const v = e.target.value;
                              if (v === '__all__') {
                                void setWitnessTarget(d.atgamesUniqueId, { roomId: null, tournamentId: null, globalOnly: false });
                              } else if (v === '__global__') {
                                void setWitnessTarget(d.atgamesUniqueId, { roomId: null, tournamentId: null, globalOnly: true });
                              } else if (v === '__nowhere__') {
                                void setWitnessTarget(d.atgamesUniqueId, { nowhere: true });
                              } else {
                                void loadWitnessTournaments(v);
                                void setWitnessTarget(d.atgamesUniqueId, { roomId: v, tournamentId: null });
                              }
                            }}
                            className="bg-raised border border-border rounded px-2 py-1 text-xs text-primary cursor-pointer"
                          >
                            <option value="__all__">All my rooms</option>
                            <option value="__global__">Global Scoreboard only</option>
                            <option value="__nowhere__">Nowhere (keep my games private)</option>
                            <optgroup label="Only one room">
                              {witnessRooms.map(r => (
                                <option key={r.id} value={r.id}>{r.name}</option>
                              ))}
                              {d.targetRoomId && !witnessRooms.some(r => r.id === d.targetRoomId) && (
                                <option value={d.targetRoomId}>{d.targetRoomName || 'Current room'}</option>
                              )}
                            </optgroup>
                          </select>

                          {d.targetRoomId && (
                            <select
                              value={d.targetTournamentId ?? ''}
                              disabled={witnessBusy}
                              onChange={e => void setWitnessTarget(d.atgamesUniqueId, {
                                roomId: d.targetRoomId, tournamentId: e.target.value || null,
                              })}
                              className="bg-raised border border-border rounded px-2 py-1 text-xs text-primary cursor-pointer"
                            >
                              <option value="">Any tournament in this room</option>
                              {(witnessTournaments[d.targetRoomId] ?? []).map(t => (
                                <option key={t.id} value={t.id}>{t.name}</option>
                              ))}
                              {/* A pointer at a tournament that has since ENDED: shown for
                                  what it is (the server already treats it as "any
                                  tournament"), not silently re-rendered as another option. */}
                              {d.targetTournamentId && witnessTournaments[d.targetRoomId]
                                && !witnessTournaments[d.targetRoomId]!.some(t => t.id === d.targetTournamentId) && (
                                <option value={d.targetTournamentId}>{d.targetTournamentName || 'Tournament'} (ended)</option>
                              )}
                            </select>
                          )}
                        </div>
                        {d.nowhere ? (
                          // Loud on purpose: a game played while this is on counts nowhere unless it is posted in time.
                          <p className="mt-1 text-xs text-neon-amber" data-testid="witness-nowhere">
                            Games you start on this device now are not posted anywhere and use no tournament
                            attempts. Finished games stay under Where your plays went for 30 days, where only
                            you can see them, post them or delete them. You can post one to the Global
                            Scoreboard, or to a tournament while its table is still open, but never to a
                            Limited attempts or Sanctioned tournament. A game that was already running when
                            you chose this still counts. To post automatically again, pick another choice
                            before you start a game. Scores you enter yourself, and scores AtGames posts for
                            its own tables, are not affected.
                          </p>
                        ) : (
                        <p className="mt-1 text-xs text-faint">
                          {d.targetRoomId
                            ? `Scores from this device go to ${d.targetRoomName || 'that room'}${
                                d.targetTournamentName
                                  ? (d.targetTournamentId && witnessTournaments[d.targetRoomId]
                                      && !witnessTournaments[d.targetRoomId]!.some(t => t.id === d.targetTournamentId)
                                      ? ` (${d.targetTournamentName} has ended, so any open tournament there)`
                                      : ` → ${d.targetTournamentName}`)
                                  : ''
                              }. Anything that doesn't match an open game there goes to the Global Scoreboard.`
                            // W26 (ADR 0032): "Global Scoreboard only" means exactly that; the one
                            // exception is a Throwdown, which has no room to point a device at.
                            : d.globalOnly
                              ? 'Scores go to your Global Scoreboard record only, plus any Throwdown you have joined.'
                              // W37 (ADR 0033): membership is entry.
                              : 'Scores count in every open tournament in every room you belong to (an event that requires check-in counts once you have checked in), plus any Throwdown you have joined. Anything that matches nothing goes to your Global Scoreboard record.'}
                          {/* W28: players believed a change needed a Witness restart, because
                              the cabinet's SENDING TO line only refreshed at check-in. */}
                          {' A change applies to the very next score; no Witness restart needed.'}
                        </p>
                        )}

                        {/* W132.3 (ADR 0046): which Arcaid screens a cabinet's backglass and DMD show. */}
                        {d.deviceType !== 'desktop' && (
                          <WitnessCabinetScreens deviceId={d.atgamesUniqueId} playerToken={playerToken} />
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted">No devices paired yet.</p>
                )}
                </div>
                {/* W27.2 (ADR 0033 §5) — where each reported play went, or why it didn't count.
                    `lg:-mt-6` lifts the list's own top margin so it starts level with the left column. */}
                {witnessDevices.length > 0 && (
                  <div className="min-w-0 lg:-mt-6"><WitnessRecentPlays playerToken={playerToken} /></div>
                )}
                </div>
              </Panel>
            </PanelGroup>

            <PanelGroup {...SETTINGS_GROUPS.notifications}>
            {/* Full width: the list of events runs in columns on a desktop. */}
            <Panel wide title="What to tell me about">
              <p className="text-xs text-muted mb-4">
                Pick the events you want to hear about, then choose how they reach you. Everything
                is off until you turn it on.
              </p>
              {notifLoading ? (
                <p className="text-sm text-muted">Loading…</p>
              ) : (
                <>
                  <div className="grid gap-x-10 lg:grid-cols-2 2xl:grid-cols-3">
                    {NOTIF_TYPES.map(({ key, label, helper }) => {
                      const checked = draftPrefs?.[key] === true;
                      // v2.72.0 — the opt-ins are ONE stored set shared by
                      // both delivery channels (and by the
                      // /arcaid-notifications Discord command), so they render
                      // once here rather than being duplicated per channel.
                      // The chips say which channels can carry each event:
                      // browser push only handles the time-sensitive subset the
                      // server reports in `webPushTypes`.
                      const pushable = notifSettings?.webPushTypes?.includes(key) ?? false;
                      return (
                        <div key={key} className="border-b border-border">
                        <label
                          className="flex items-start justify-between gap-3 py-2.5 cursor-pointer"
                        >
                          <span className="min-w-0">
                            <span className="block text-sm text-primary">
                              {label}
                              <span className="ml-2 inline-flex gap-1 align-middle">
                                <span className="px-1.5 py-px rounded text-[10px] border border-border text-faint">DM</span>
                                {pushable && (
                                  <span className="px-1.5 py-px rounded text-[10px] border border-border text-faint">Push</span>
                                )}
                              </span>
                            </span>
                            <span className="block text-xs text-faint">{helper}</span>
                          </span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={checked}
                            onClick={() => toggle(key)}
                            className={`shrink-0 mt-0.5 w-9 h-5 rounded-full border transition-colors ${checked ? 'bg-neon-cyan/30 border-neon-cyan/50' : 'bg-surface border-border'}`}
                          >
                            <span
                              className={`block w-4 h-4 rounded-full bg-primary transition-transform ${checked ? 'translate-x-4' : 'translate-x-0.5'}`}
                              style={{ marginTop: '1px' }}
                            />
                          </button>
                        </label>
                        {key === 'playReminder' && checked && (
                          <div className="flex items-center gap-2 pb-2.5 text-xs text-faint">
                            <label htmlFor="play-reminder-hours">Remind me after</label>
                            <select
                              id="play-reminder-hours"
                              value={typeof draftPrefs?.playReminderHours === 'number' ? draftPrefs.playReminderHours : 24}
                              onChange={e => setReminderHours(Number(e.target.value))}
                              className="bg-surface border border-border rounded px-2 py-1 text-sm text-primary"
                            >
                              {(notifSettings?.playReminderHourOptions ?? DEFAULT_REMINDER_HOURS).map(h => (
                                <option key={h} value={h}>{h} hours</option>
                              ))}
                            </select>
                          </div>
                        )}
                        </div>
                      );
                    })}
                  </div>
                  {/* v2.125.0 — Arcaid Chat Responses. Rendered BELOW the list
                      and outside its map on purpose: every entry above is an
                      outbound DM defaulting to OFF, while this is an inbound
                      reply defaulting to ON, so `draftPrefs?.[key] === true`
                      (the list's test) would show it off for anyone who has
                      never touched it. It also has no delivery-channel chips —
                      it isn't delivered anywhere, it's a reply in the channel
                      the person is already typing in. */}
                  <label
                    className="flex items-start justify-between gap-3 py-2.5 max-w-3xl cursor-pointer"
                    data-testid="chat-responses-pref"
                  >
                    <span className="min-w-0">
                      <span className="block text-sm text-primary">
                        Arcaid chat responses to my messages
                      </span>
                      <span className="block text-xs text-faint">
                        Lets the bot reply in Discord when you say something it recognises — a table
                        name, or a question like &ldquo;how long left?&rdquo;. Turn it off and it
                        will ignore you everywhere. You can also say &ldquo;Arcaid, shush&rdquo; in
                        chat.
                      </span>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={draftPrefs?.chatResponses !== false}
                      aria-label="Arcaid chat responses to my messages"
                      onClick={() => setDraftPrefs(prev => ({
                        ...(prev ?? {}),
                        chatResponses: !(prev?.chatResponses !== false),
                      }))}
                      className={`shrink-0 mt-0.5 w-9 h-5 rounded-full border transition-colors ${
                        draftPrefs?.chatResponses !== false
                          ? 'bg-neon-cyan/30 border-neon-cyan/50'
                          : 'bg-surface border-border'
                      }`}
                    >
                      <span
                        className={`block w-4 h-4 rounded-full bg-primary transition-transform ${
                          draftPrefs?.chatResponses !== false ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                        style={{ marginTop: '1px' }}
                      />
                    </button>
                  </label>
                  {notifSaveError && (
                    <p className="mt-2 text-xs text-rose-400 inline-flex items-center gap-1">
                      <AlertCircle size={12} /> {notifSaveError}
                    </p>
                  )}
                  {notifSaved && (
                    <p className="mt-2 text-xs text-emerald-400 inline-flex items-center gap-1">
                      <CheckCircle2 size={12} /> Saved.
                    </p>
                  )}
                  <div className="mt-3">
                    <Button onClick={savePrefs} disabled={notifSaving || !notifDirty}>
                      {notifSaving ? 'Saving…' : 'Save'}
                    </Button>
                  </div>
                </>
              )}
            </Panel>

                  {/* v2.72.0 (Discord HQ) — the two delivery channels, side by
                      side, each owning its own status. Browser push is a
                      per-device switch; Discord DMs depend on something the
                      user can't see (whether they share a server with the bot),
                      so that block states the verdict plainly instead of
                      implying the toggles above are enough. G20: each is its
                      own panel in the Notifications group. */}
                    {!notifLoading && vapidKey && (
                      <Panel title="Browser push">
                        {pushSupported ? (
                          <>
                            <label className="flex items-start justify-between gap-3 py-2 cursor-pointer">
                              <span className="min-w-0">
                                <span className="block text-sm text-primary">Push on this device</span>
                                <span className="block text-xs text-faint">
                                  Time-sensitive events arrive as browser notifications, even when Arcaid
                                  isn't open. No Discord account needed.
                                </span>
                              </span>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={pushSubscribed}
                                disabled={pushBusy}
                                onClick={togglePush}
                                className={`shrink-0 mt-0.5 w-9 h-5 rounded-full border transition-colors disabled:opacity-50 ${pushSubscribed ? 'bg-neon-cyan/30 border-neon-cyan/50' : 'bg-surface border-border'}`}
                              >
                                <span
                                  className={`block w-4 h-4 rounded-full bg-primary transition-transform ${pushSubscribed ? 'translate-x-4' : 'translate-x-0.5'}`}
                                  style={{ marginTop: '1px' }}
                                />
                              </button>
                            </label>
                            {pushError && (
                              <p className="mt-1 text-xs text-rose-400 inline-flex items-start gap-1">
                                <AlertCircle size={12} className="mt-0.5 shrink-0" /> {pushError}
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="text-xs text-faint">
                            Not supported in this browser. On iPhone/iPad, add Arcaid to your Home Screen
                            first, then enable push from the installed app.
                          </p>
                        )}
                      </Panel>
                    )}

                    {!notifLoading && (
                    <Panel title="Discord DMs">
                      {!notifSettings?.discord.available ? (
                        <p className="text-xs text-faint">
                          You're signed in with Google. Link a Discord account above if you'd like DMs —
                          browser push works without one.
                        </p>
                      ) : !notifSettings.discord.gatewayReady ? (
                        <p className="text-xs text-faint inline-flex items-start gap-1">
                          <AlertCircle size={12} className="mt-0.5 shrink-0" />
                          Couldn't check delivery status right now. Your settings are saved either way.
                        </p>
                      ) : notifSettings.discord.reachable ? (
                        <p className="text-xs text-emerald-400 inline-flex items-start gap-1">
                          <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
                          <span>
                            Enabled{' '}
                            {notifSettings.discord.via === 'global'
                              ? '(Arcaid community server)'
                              : notifSettings.discord.viaRoomName
                                ? `(you share ${notifSettings.discord.viaRoomName}'s server)`
                                : "(you share a server with the Arcaid bot)"}
                          </span>
                        </p>
                      ) : (
                        <>
                          <p className="text-xs text-amber-400 inline-flex items-start gap-1">
                            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                            <span>
                              Discord can only deliver DMs if you share a server with the Arcaid bot.
                            </span>
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            {notifSettings.discord.connectAvailable && (
                              <Button size="sm" onClick={startConnect} disabled={connectBusy}>
                                <Link2 size={12} />
                                {connectBusy ? 'Connecting…' : 'Connect Discord notifications'}
                              </Button>
                            )}
                            {notifSettings.discord.inviteUrl && (
                              <a
                                href={notifSettings.discord.inviteUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-neon-cyan hover:underline"
                              >
                                or join the server yourself
                              </a>
                            )}
                          </div>
                          <p className="mt-2 text-xs text-faint">
                            Prefer not to? Turn on browser push instead — it needs nothing from Discord.
                          </p>
                        </>
                      )}
                      {connectNotice && (
                        <p
                          className={`mt-2 text-xs inline-flex items-start gap-1 ${connectNotice.kind === 'success' ? 'text-emerald-400' : 'text-rose-400'}`}
                        >
                          {connectNotice.kind === 'success'
                            ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
                            : <AlertCircle size={12} className="mt-0.5 shrink-0" />}
                          {connectNotice.text}
                        </p>
                      )}
                    </Panel>
                    )}
            </PanelGroup>

            <PanelGroup {...SETTINGS_GROUPS.danger}>
            <Panel wide title={<><AlertTriangle size={14} /> Delete my account</>}>
              <p className="text-xs text-muted mb-1.5">
                Deleting your account removes your profile, avatar, chosen display name,
                proof photos, comments, ratings, and friends, and unlinks your Discord login.
              </p>
              <p className="text-xs text-muted mb-4">
                Your scores stay on the leaderboards under your game handle, but they're
                de-identified — no longer tied to your Discord account. This can't be undone.
              </p>
              <Button
                variant="danger"
                onClick={() => { setConfirmText(''); setDeleteError(null); setShowDeleteModal(true); }}
              >
                <Trash2 size={14} /> Delete my account
              </Button>
            </Panel>
            </PanelGroup>
              </>
            )}
    </ArcaidPage>
  );
}
