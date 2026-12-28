import { useEffect, useMemo, useRef, useState } from 'react';
import Switch from '../components/parts/Switch';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, AlertTriangle, SlidersHorizontal, Trash2 } from 'lucide-react';
import { api, getToken, getTokenDiscordId, getTokenRole } from '../lib/api';
import Panel, { PanelGroup } from '../components/parts/Panel';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import type { JumpItem } from '../components/parts/JumpList';
import Button, { ButtonLink } from '../components/parts/Button';
import { Dialog } from '../components/parts/Dialog';
import { SearchInput, Select, TextInput } from '../components/parts/Field';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useRoom } from '../contexts/RoomContext';
import { useToast } from '../components/Toast';
import { useConfirm } from '../hooks/useConfirm';
import { useTheme } from '../components/themeContext';
import { normalizeThemeId, type ThemeId } from '../lib/themeIds';
import ThemePicker from '../components/ThemePicker';
import { FloorToggle } from '../components/FloorToggle';
import { roomFloorChoice, UI_FLOOR_KEY } from '../lib/floor';
import ConfirmModal from '../components/ConfirmModal';
import { SettingSwitchRow } from '../components/SettingRow';
import MemberAdminPicker from '../components/MemberAdminPicker';
import ChatResponsesSettings from '../components/ChatResponsesSettings';
import DiscordBotInvite from '../components/DiscordBotInvite';
import { PlayerAvatar } from '../components/ScoreboardComponents';
import { TIMEZONES } from '../lib/timezone';
import DiscordJoinRolePicker from '../components/DiscordJoinRolePicker';
import DiscordCommandPolicy, { DISCORD_COMMAND_POLICY_KEY } from '../components/DiscordCommandPolicy';
import DiscordAnnounceRoutes, { DISCORD_ANNOUNCE_ROUTES_KEY } from '../components/DiscordAnnounceRoutes';
import DiscordRunRecapPosts, { DISCORD_RUN_RECAPS_ENABLED_KEY } from '../components/DiscordRunRecapPosts';
import DiscordScorePosts, { DISCORD_SCORE_POSTS_ENABLED_KEY, DISCORD_SCORE_POSTS_TOP_N_KEY } from '../components/DiscordScorePosts';
import { DEFAULT_TIMEZONE, ROOM_TIMEZONE_KEY, zoneLabel } from '../lib/timezone';
// v2.116.0 (C1) — the Leaderboard Display controls moved to the admin
// Leaderboard page's display rail, where they edit against the REAL
// scoreboard. This page still has to CLAIM their keys (see `managedKeys`), so
// the toggle map is imported from its new home rather than re-declared here.
import { SCOREBOARD_TOGGLES } from '../lib/displaySettings';

/**
 * Validate-credentials button for the iScored panel. Hits the
 * `/iscored/validate` endpoint which performs a quick Playwright login to
 * the room's iScored account (10–20s with retry). Useful for debugging
 * "activation works but deactivation fails" scenarios where env-fallback
 * creds work but per-room creds are misconfigured.
 */
function IScoredCredentialsCheck() {
  const room = useRoom();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; username?: string; error?: string } | null>(null);

  const run = async () => {
    setChecking(true);
    setResult(null);
    try {
      const res = await api.post<{ ok: boolean; username?: string; error?: string }>(
        `/rooms/${room.roomId}/iscored/validate`, {},
      );
      setResult(res);
    } catch (err) {
      setResult({ ok: false, error: (err as Error | undefined)?.message || 'Validation request failed' });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="secondary" onClick={run} disabled={checking}>
        {checking ? 'Validating…' : 'Validate Credentials'}
      </Button>
      {result && (
        result.ok ? (
          <span className="text-[13px] text-neon-green">
            ✓ Logged in as <span className="font-mono">{result.username}</span>
          </span>
        ) : (
          <span className="text-[13px] ink-danger">
            ✗ {result.error}{result.username ? ` (tried: ${result.username})` : ''}
          </span>
        )
      )}
    </div>
  );
}

/** `GET /:roomId/admin/guild-members/search` result row (admin guild-wide
 *  typeahead, feature/admin-users-card Task B) — same shape as the Picks
 *  nominee typeahead's `NomineeSuggestion` (both wrap `searchGuildMembers`). */
interface GuildMemberSuggestion {
  discordUserId: string;
  displayName: string;
  username: string;
  avatarHash: string | null;
}

/**
 * Guild-wide "Add Discord Admin" typeahead (feature/admin-users-card Task B).
 *
 * Mirrors the Picks page's nominee typeahead pattern exactly (300ms debounce,
 * 2-char minimum, AbortController stale-response guard, query-keyed results)
 * but searches the room's ENTIRE linked Discord guild via the admin-gated
 * `GET /:roomId/admin/guild-members/search` route, rather than just the
 * room roster `<MemberAdminPicker>` reads — so an admin can promote a guild
 * member who hasn't joined the room in Arcaid yet. Only rendered when the
 * room has a linked guild (`DISCORD_GUILD_ID` set); rooms without one keep
 * the existing roster-based `<MemberAdminPicker>` unchanged.
 */
function GuildAdminTypeahead({
  roomId, excludeIds, viewerDiscordId, onAdded, onError,
}: {
  roomId: string;
  /** Discord ids already admins of this room — filtered out of results. */
  excludeIds: Set<string>;
  /** The viewing admin's own Discord id (decoded from the admin JWT), or
   *  null when not applicable (local-admin login) — excluded from results. */
  viewerDiscordId: string | null;
  onAdded: (member: GuildMemberSuggestion) => void;
  onError: (message: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [fetched, setFetched] = useState<{ query: string; list: GuildMemberSuggestion[] } | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 300);
    return () => window.clearTimeout(t);
  }, [query]);

  const trimmedQuery = debouncedQuery.trim().replace(/^@/, '');
  const searchActive = trimmedQuery.length >= 2;
  // Results are stored WITH the query that produced them and rendered only
  // while that query is still current — same idiom as Picks.tsx's nominee
  // typeahead, so a stale response can't briefly render under a new query.
  const results = searchActive && fetched?.query === trimmedQuery ? fetched.list : null;

  useEffect(() => {
    if (!searchActive) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    fetch(`/api/rooms/${roomId}/admin/guild-members/search?q=${encodeURIComponent(trimmedQuery)}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      signal: controller.signal,
    })
      .then(r => (r.ok ? r.json() : { members: [] }))
      .then((data: { members?: GuildMemberSuggestion[] }) => {
        if (controller.signal.aborted) return;
        setFetched({ query: trimmedQuery, list: data.members ?? [] });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFetched(null);
      });
    return () => controller.abort();
  }, [searchActive, trimmedQuery, roomId]);

  const visible = (results ?? []).filter(
    m => m.discordUserId !== viewerDiscordId && !excludeIds.has(m.discordUserId),
  );

  const handlePick = async (member: GuildMemberSuggestion) => {
    if (addingId) return;
    setAddingId(member.discordUserId);
    try {
      await api.post(`/rooms/${roomId}/admins/discord`, { discord_user_id: member.discordUserId });
      setQuery('');
      setDebouncedQuery('');
      setFetched(null);
      onAdded(member);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to add admin');
    } finally {
      setAddingId(null);
    }
  };

  return (
    <div>
      <SearchInput
        id="guild-admin-search"
        label="Add from Discord server"
        placeholder="Search Discord server members…"
        value={query}
        onChange={e => setQuery(e.target.value)}
        aria-label="Search Discord server members"
        className="mb-2"
      />
      {results !== null && (
        visible.length > 0 ? (
          <div data-testid="guild-admin-typeahead" className="max-h-56 overflow-y-auto border border-border rounded divide-y divide-border/40">
            {visible.map(m => (
              <button
                key={m.discordUserId}
                type="button"
                onClick={() => handlePick(m)}
                disabled={addingId !== null}
                className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-border/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <PlayerAvatar
                  username={m.displayName}
                  discordUserId={m.discordUserId}
                  avatarHash={m.avatarHash}
                  size={24}
                />
                <span className="text-sm text-primary min-w-0 wrap-anywhere flex-1">{m.displayName}</span>
                {addingId === m.discordUserId && <span className="text-xs text-faint flex-shrink-0">Adding…</span>}
              </button>
            ))}
          </div>
        ) : (
          <p className="text-faint text-xs px-1" data-testid="guild-admin-typeahead-empty">
            No matching Discord server members.
          </p>
        )
      )}
    </div>
  );
}

interface LocalAdmin {
  id: string;
  username: string;
  display_name: string;
  created_at: string;
}

interface DiscordAdmin {
  discord_user_id: string;
  role: string;
  /** v2.49.0 — resolved via user_profiles (or a best-effort Discord REST
   *  fallback server-side for never-logged-in admins). Null when neither
   *  source has a name. */
  display_name: string | null;
  username: string | null;
}

/** v2.39.0 — GET /:roomId/admin/members (member picker). */
interface RoomMember {
  userId: string;
  joinedAt: string;
  source: string;
  displayName: string | null;
  avatarHash: string | null;
  avatarUrl: string | null;
}

interface PendingInvite {
  id: string;
  token: string;
  display_name: string;
  discord_user_id: string | null;
  created_by: string | null;
  expires_at: string;
  created_at: string;
}

const SENSITIVE_KEYS = ['ISCORED_PASSWORD', 'ADMIN_PASSWORD_HASH', 'ATGAMES_PASSWORD'];
const ENC_MASK_PREFIX = 'mask:';
const isMaskedSecret = (v: string | undefined | null): boolean =>
  typeof v === 'string' && v.startsWith(ENC_MASK_PREFIX);

// Settings keys that look editable but are functional no-ops: the live room
// name/slug come from the game_rooms table (RoomContext), not these keys — they
// only seed the FIRST room at bootstrap (see migrateToMultiRoom). Rendered
// read-only and excluded from dirty tracking + the save payload.
const DEAD_KEYS = new Set(['GAME_ROOM_NAME', 'GAME_ROOM_SLUG']);

// Saving a change to any of these asks for explicit confirmation first — each
// flips how players reach or use the room.
// NOT included: ISCORED_ALLOW_DELETE. The confirm() fires on ANY change to a
// listed key, and its copy ("This affects how players access this room") is
// wrong for it in both directions — turning the switch OFF is the strictly
// safer direction and must not be nagged, and turning it back ON restores the
// default behaviour rather than changing player access. The toggle's own
// description carries the consequence.
const DANGEROUS_KEYS = ['ISCORED_ENABLED', 'DISCORD_ENABLED', 'GLOBAL_SCOREBOARD_ENABLED', 'JOIN_POLICY'];

// D2 (standalone rooms, v2.32.0) — same default-on semantics as
// SetupChecklist.tsx's isFlagOn: missing/undefined reads as enabled, matching
// the server-side `isDiscordEnabledForRoom`/`getIScoredCredsForRoom` checks
// (`raw !== 'false'`). Categories gated behind an integration toggle.
const isFlagOn = (settings: Record<string, string>, key: string): boolean => settings[key] !== 'false';
type Integration = 'Discord' | 'iScored' | 'AtGames';
const INTEGRATION_GATE_KEYS: Record<Integration, string> = {
  Discord: 'DISCORD_ENABLED',
  iScored: 'ISCORED_ENABLED',
  AtGames: 'ATGAMES_ENABLED',
};

/**
 * Style-system revamp P1 (prune) — v1 card keys read ONLY by
 * `deriveCardProps`, which runs only when a room has no `SCOREBOARD_STYLE`.
 * Migration 144 gave every room a style, so none of these affects any live
 * room; their editors were removed from the "Show more styles → Customize"
 * disclosure (owner field report, 2026-08-15: "Game Columns, Card Size, Card
 * Layout ... don't seem to make any difference to the cards displayed").
 *
 * They stay listed here for ONE reason: `managedKeys` below must keep
 * claiming them, or a room with a stored value would surface it as a raw
 * text input in the "Other" card — the same leak P0 fixed for ADMIN_THEME
 * and SCOREBOARD_RANKINGS_STYLE. Delete this list only when the legacy
 * `deriveCardProps` path itself is retired and the rows are migrated away.
 */
const LEGACY_CARD_KEYS = [
  'SCOREBOARD_GAME_COLUMNS', 'SCOREBOARD_CARD_SIZE', 'SCOREBOARD_CARD_LAYOUT',
  'SCOREBOARD_WHEEL_SCALE', 'SCOREBOARD_BG_FILL', 'SCOREBOARD_BG_SIZE',
  'SCOREBOARD_SCORE_STYLE', 'SCOREBOARD_GLASS_OPACITY',
  'SCOREBOARD_SCORE_COLUMNS', 'SCOREBOARD_CARD_OPACITY',
];

/**
 * The keys this page's fields edit, plus the appearance keys the Leaderboard
 * page edits (C1, v2.116.0): `managedKeys` claims them all, or a stored value
 * would surface as a raw text input under "Other".
 */
const CLAIMED_FIELD_KEYS = [
  'SCOREBOARD_LAYOUT', 'SCOREBOARD_GAME_TITLE_STYLE', 'SCOREBOARD_MAX_SCORES', 'SCOREBOARD_RANKINGS_POSITION',
  'SCOREBOARD_ZOOM', 'SCOREBOARD_QR_MODE',
  'KIOSK_REFRESH_SECONDS', 'KIOSK_ZOOM',
  ...DEAD_KEYS,
  'DISCORD_GUILD_ID', 'DISCORD_ANNOUNCEMENT_CHANNEL_ID', 'DISCORD_INVITE_URL',
  'ISCORED_USERNAME', 'ISCORED_PASSWORD', 'ISCORED_PUBLIC_URL',
  // P7 (v2.139.0) — the room owner's OWN AtGames account, used to read that
  // account's private tournaments. Players never supply credentials here.
  'ATGAMES_EMAIL', 'ATGAMES_PASSWORD',
];

// Style-system revamp P0 (item 10): REQUIRE_SCORE_PHOTO is submission policy,
// not appearance; it renders in the Scores panel.
const GAME_ROOM_TOGGLES: Record<string, { label: string; description: string; defaultOn?: boolean }> = {
  'REQUIRE_SCORE_PHOTO': {
    label: 'Require Photo with Score Submission',
    description: "Players must add a photo when they submit a score from the leaderboard.",
  },
};

// Toggles that render inside the Kiosk card
const KIOSK_TOGGLES: Record<string, { label: string; description: string; defaultOn?: boolean }> = {
  'KIOSK_ENABLED': {
    label: 'Kiosk Mode',
    description: "The full-screen page for a TV, at /{slug}/kiosk. Off: that page is not found.",
    defaultOn: true,
  },
  'KIOSK_AUTO_SCROLL': {
    label: 'Kiosk Auto-Scroll',
    description: "When the cards are wider than the screen, the kiosk slowly scrolls back and forth so every card gets screen time.",
    defaultOn: true,
  },
};

// Toggles that render inside the iScored credential card. ISCORED_ALLOW_DELETE
// is the per-room kill-switch for iScored game DELETES: absent or 'true' keeps
// today's behaviour, 'false' means no Arcaid code path may remove a game from
// this room's iScored board (cleanup archives locally instead; admin deletes
// are refused). Locking, hiding, creating and lineup order are unaffected.
// Deliberately NOT in DANGEROUS_KEYS — see the note there.
const ISCORED_TOGGLES: Record<string, { label: string; description: string; defaultOn?: boolean }> = {
  'ISCORED_ALLOW_DELETE': {
    label: 'Allow Arcaid to delete games on iScored',
    description: "On: a finished game is removed from iScored by each tournament's Cleanup rule, and admins can delete games there. Off: Arcaid never deletes a game from iScored; it only archives its own copy. Turn it off when you share the iScored room or do not own it.",
    defaultOn: true,
  },
  'ISCORED_LOCK_ON_COMPLETE': {
    label: 'Lock finished games on iScored',
    description: "On: when a round ends, its game takes no more scores on iScored. Off: people can keep playing it there, but scores posted after the round are not copied to Arcaid.",
    defaultOn: true,
  },
};

// Remaining feature toggles (Discord/iScored/submissions)
const TOGGLE_SETTINGS: Record<string, { label: string; description: string; defaultOn?: boolean }> = {
  'ATGAMES_ENABLED': {
    label: 'AtGames Score Sync',
    description: "Reads scores for this room's Live Events from an AtGames private tournament, so cabinet players do not type them in. Needs the AtGames email and password. AtGames records when a player leaves a table, so a score proves it landed inside the round, never how long it was played.",
    defaultOn: true,
  },
  'ISCORED_ENABLED': {
    label: 'iScored Integration',
    description: "Copies scores from an iScored board (legacy). They arrive by name only and cannot be verified: anyone who can use your iScored board can post under any name. They stay in this room and never reach the Global Scoreboard.",
    defaultOn: true,
  },
  'DISCORD_ENABLED': {
    label: 'Discord Integration',
    description: "The bot posts tournament announcements and sends DMs for this room. Turning it off silences all of it and keeps your server settings.",
    defaultOn: true,
  },
  'DISCORD_MENTIONS_ENABLED': {
    label: 'Discord @Mentions',
    description: "The bot @mentions players in announcements (winner picks, reminders). Off uses their names instead.",
    defaultOn: true,
  },
  'GLOBAL_SCOREBOARD_ENABLED': {
    label: 'Post Scores to Global Scoreboard',
    description: "Scores submitted in this room also go to the Global Scoreboard. Players can still opt out.",
    defaultOn: true,
  },
  // v2.80.0 — room-listing toggle (membership & privacy model, Phase 2).
  // Default-on: unlisted rooms are still fully reachable by direct link (see
  // JOIN_POLICY below for the separate "who can view" axis) — this only
  // governs whether the room surfaces on the landing page / room lists.
  'ROOM_LISTED': {
    label: 'Listed on Arcaid',
    description: "Shows this room on the Arcaid landing page and in room lists. Off: people need the link.",
    defaultOn: true,
  },
  // v2.56.0 — 'ENABLE_GAME_PICK_AWARD' was removed. It ANDed with each
  // tournament's "Winner picks next game" setting but was absent (→ off) for
  // most rooms and never referenced by TournamentForm, so the tournament form
  // showed live-looking pick controls that this switch silently disabled.
  // Winner-picks is now per-tournament only; do not reintroduce it here.
};

// v2.125.0 — "Arcaid Chat Responses" (v2.123.0's "Arcaid Callout Responses").
//
// The old global `ENABLE_CALLOUTS` toggle lived in TOGGLE_SETTINGS above and
// was a lie on this page: it wrote a PER-ROOM setting that nothing read, while
// the bot gated on the GLOBAL `process.env.ENABLE_CALLOUTS` and replied in
// every guild it could see. The four keys below are the real per-room gate; the
// LIST they draw from is global and managed by the super admin under
// Admin → Settings → Arcaid Chat Responses.
//
// Rendered by `ChatResponsesSettings` inside the Discord card rather than
// through TOGGLE_SETTINGS/TOGGLE_DEFAULTS' default-resolved diffing, because
// absent must read as OFF and stay that way until someone opts in.
//
// The two v2.123.0 keys are still claimed by `managedKeys` below: the boot
// migration deletes them, but a room whose rows were read before that ran must
// not surface them as raw text inputs in the "Other" card.
const CHAT_RESPONSES_KEYS = [
  'CHAT_RESPONSES_ENABLED',
  'CHAT_RESPONSES_CATEGORIES',
  'CHAT_RESPONSES_CHANNEL_IDS',
  'CHAT_RESPONSES_COOLDOWN_SEC',
  // The one-by-one checklist inside each kind (ChatResponsesSettings).
  'CHAT_RESPONSES_SELECTION',
];
const LEGACY_CALLOUTS_KEYS = ['CALLOUTS_ENABLED', 'CALLOUTS_CHANNEL_ID'];

// v2.39.0 — approval rooms. Rendered as its own 2-option select (kept out of
// TOGGLE_SETTINGS/boolean diffing since it reads more naturally as a named
// policy than an on/off).
const JOIN_POLICY_KEY = 'JOIN_POLICY';
const JOIN_POLICY_META = { label: 'Room visibility' };
const JOIN_POLICY_OPTIONS: { value: string; label: string; help: string }[] = [
  { value: 'open', label: 'Open', help: 'Anyone can see the scores and join at once.' },
  { value: 'approval', label: 'Approval required', help: 'Only members can see the room. Everyone else sees no scores or leaderboards until a room admin approves their request to join.' },
  { value: 'discord_role', label: 'Discord role required', help: 'Anyone can see the room, but only people with a role you choose in your Discord server can join and submit scores.' },
];
// v2.213.0 - the Discord roles that may join a 'discord_role' room (and,
// on an approval room with auto-approve on, the roles auto-approved).
const JOIN_ROLE_IDS_KEY = 'DISCORD_JOIN_ROLE_IDS';

// v2.80.0 — auto-approve join requests from members of the room's linked
// Discord guild. Rendered beside JOIN_POLICY (only meaningful when policy is
// 'approval'); a plain boolean toggle otherwise, default off.
// 2026-08-17 — the site-wide "link your Discord" banner shown to players in
// this room who can't receive its Discord features. Framed POSITIVELY (default
// on, 'false' disables) to match ROOM_LISTED and avoid double-negative logic in
// the reader; the label reads as the suppression switch the owner asked for.
const DISCORD_REMINDERS_KEY = 'DISCORD_LINK_REMINDERS';
const DISCORD_REMINDERS_META = {
  label: 'Discord link reminders',
  description: "Show players who can't receive this room's Discord features a banner asking them to link Discord or join the server. Turn off if you use Discord for announcements but don't need players reachable there.",
};

const AUTO_APPROVE_GUILD_KEY = 'AUTO_APPROVE_GUILD_MEMBERS';
const AUTO_APPROVE_GUILD_META = {
  label: 'Auto-approve Discord server members',
  description: "When someone from this room's linked Discord server requests to join, approve them instantly. Requires the Discord Guild ID setting; anyone the bot can't verify still lands in the manual approval queue.",
};

// Every boolean on/off toggle key → its default-when-absent value, aggregated
// from the toggle maps + the two inline toggles. Used by the dirty diff so a
// toggle flipped on then back off reads as clean: an absent value and an
// explicit 'false'/'true' that resolve to the same effective state must not
// count as a change (off-default toggles store nothing until touched, so
// undefined-vs-'false' was wrongly showing as dirty).
const TOGGLE_DEFAULTS: Record<string, boolean> = {
  ...Object.fromEntries(Object.entries(SCOREBOARD_TOGGLES).map(([k, v]) => [k, !!v.defaultOn])),
  ...Object.fromEntries(Object.entries(KIOSK_TOGGLES).map(([k, v]) => [k, !!v.defaultOn])),
  ...Object.fromEntries(Object.entries(GAME_ROOM_TOGGLES).map(([k, v]) => [k, !!v.defaultOn])),
  ...Object.fromEntries(Object.entries(ISCORED_TOGGLES).map(([k, v]) => [k, !!v.defaultOn])),
  ...Object.fromEntries(Object.entries(TOGGLE_SETTINGS).map(([k, v]) => [k, !!v.defaultOn])),
  SCOREBOARD_MOBILE_VERTICAL: true,
  SCOREBOARD_LOGO_ENABLED: true,
  [AUTO_APPROVE_GUILD_KEY]: false,
};

// True iff key k differs between two settings snapshots. Boolean toggles compare
// by effective on/off (default-resolved); everything else by string value.
const settingChanged = (k: string, a: Record<string, string>, b: Record<string, string>): boolean => {
  // G29: the carpet floor is 'on'/'off' with absent = on, so it compares by
  // the state it shows, like the boolean toggles below.
  if (k === UI_FLOOR_KEY) return roomFloorChoice(a[k]) !== roomFloorChoice(b[k]);
  if (k in TOGGLE_DEFAULTS) {
    const eff = (src: Record<string, string>) => (src[k] !== undefined ? src[k] === 'true' : TOGGLE_DEFAULTS[k]);
    return eff(a) !== eff(b);
  }
  return (a[k] ?? '') !== (b[k] ?? '');
};

const SETTING_LABELS: Record<string, { label: string; description: string }> = {
  // Discord
  DISCORD_GUILD_ID: { label: 'Guild ID', description: 'Your Discord server ID. Right-click the server name and choose Copy Server ID (needs Developer Mode).' },
  DISCORD_ANNOUNCEMENT_CHANNEL_ID: { label: 'Default Announcement Channel ID', description: 'Used when a tournament has no channel of its own. Right-click the channel and choose Copy Channel ID.' },
  DISCORD_INVITE_URL: { label: 'Discord Invite URL', description: 'Public invite link, shown on the landing page.' },
  // iScored
  ISCORED_USERNAME: { label: 'iScored Username', description: "Login email or username for your room's iScored.info account." },
  ISCORED_PASSWORD: { label: 'iScored Password', description: 'Used to create games and read scores. Stored encrypted.' },
  ISCORED_PUBLIC_URL: { label: 'iScored Public URL', description: 'Your public leaderboard, for example https://iscored.info/your_account.' },
  // AtGames
  ATGAMES_EMAIL: { label: 'AtGames Email', description: "The account that owns the private tournaments this room reads. Yours, not a player's: nobody else has to share a login." },
  ATGAMES_PASSWORD: { label: 'AtGames Password', description: 'Stored encrypted, never shown again after saving, and only ever sent to AtGames.' },
  // Kiosk
  KIOSK_REFRESH_SECONDS: { label: 'Kiosk Auto-Refresh (seconds)', description: 'How often the kiosk reloads its scores. Default 60; 0 turns it off.' },
  KIOSK_ZOOM: { label: 'Kiosk Zoom (%)', description: '130 to 150 reads well across a room. Empty uses the Scoreboard zoom.' },
};

const MASKED_PLACEHOLDER = 'Stored. Type to replace it.';

export default function Settings() {
  const room = useRoom();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { publicTheme, setPublicTheme, setPublicFloor } = useTheme();
  const [settings, setSettings] = useState<Record<string, string>>({});
  // Snapshot of the last-loaded/saved settings — the dirty baseline. State (not
  // a ref) so resetting it after save/load triggers a recompute of `isDirty`.
  const [baseline, setBaseline] = useState<Record<string, string>>({});
  const [ask, confirmDialog] = useConfirm();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  // D2 (standalone rooms, v2.32.0) — an integration that is switched off shows
  // only its switches; its settings are behind a button. Session-only reveal.
  const [revealedIntegrations, setRevealedIntegrations] = useState<Set<Integration>>(new Set());

  // Users state
  const [localAdmins, setLocalAdmins] = useState<LocalAdmin[]>([]);
  const [discordAdmins, setDiscordAdmins] = useState<DiscordAdmin[]>([]);
  const [pendingInvites, setPendingInvites] = useState<PendingInvite[]>([]);
  const [showDiscordForm, setShowDiscordForm] = useState(false);
  const [newDiscordUser, setNewDiscordUser] = useState('');
  const [addingDiscord, setAddingDiscord] = useState(false);
  const [deleteAdminTarget, setDeleteAdminTarget] = useState<LocalAdmin | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  // v2.39.0 — member picker (replaces raw-ID pasting as the primary add-admin
  // flow; the manual input below stays as an "advanced" fallback). The picker
  // UI itself lives in <MemberAdminPicker> (member-picker admin add rider) —
  // names + avatars, provider-agnostic (works for `google:*` ids too).
  const [roomMembers, setRoomMembers] = useState<RoomMember[]>([]);
  // feature/admin-users-card Task B — the viewing admin's own Discord id
  // (decoded from the admin JWT), used to exclude them from the guild-wide
  // typeahead's suggestion list. Null for local-admin logins (no Discord
  // identity on that token).
  const viewerDiscordId = useMemo(() => getTokenDiscordId(), []);

  // These reads set state in their promise callbacks, after they answer (X8.2).
  const fetchAdmins = () => api.get<{ localAdmins: LocalAdmin[]; discordAdmins: DiscordAdmin[] }>(`/rooms/${room.roomId}/admins`)
    .then(data => {
      setLocalAdmins(data.localAdmins);
      setDiscordAdmins(data.discordAdmins);
    })
    .catch(() => { /* best effort: the list stays as it was */ });

  const fetchInvites = () => api.get<PendingInvite[]>(`/rooms/${room.roomId}/admins/invites`)
    .then(data => setPendingInvites(data))
    .catch(() => { /* best effort: the list stays as it was */ });

  const fetchRoomMembers = () => api.get<RoomMember[]>(`/rooms/${room.roomId}/admin/members`)
    .then(data => setRoomMembers(data))
    .catch(() => { /* best effort: the list stays as it was */ });

  const handleDeleteAdmin = async () => {
    if (!deleteAdminTarget) return;
    try {
      await api.delete(`/rooms/${room.roomId}/admins/local/${deleteAdminTarget.id}`);
      toast(`Removed ${deleteAdminTarget.display_name || deleteAdminTarget.username}`, 'success');
      setDeleteAdminTarget(null);
      fetchAdmins();
    } catch {
      toast('Failed to remove admin', 'error');
    }
  };

  const handleCancelInvite = async (id: string) => {
    try {
      await api.delete(`/rooms/${room.roomId}/admins/invites/${id}`);
      toast('Invite cancelled', 'success');
      fetchInvites();
    } catch {
      toast('Failed to cancel invite', 'error');
    }
  };

  const handleAddDiscordAdmin = async () => {
    if (!newDiscordUser.trim()) return;
    setAddingDiscord(true);
    try {
      await api.post(`/rooms/${room.roomId}/admins/discord`, { discord_user: newDiscordUser.trim() });
      toast('Discord admin added. They can now log in via Discord OAuth.', 'success');
      setNewDiscordUser('');
      setShowDiscordForm(false);
      fetchAdmins();
    } catch (err) {
      toast((err as Error).message || 'Failed to add Discord admin', 'error');
    } finally {
      setAddingDiscord(false);
    }
  };

  const handleRemoveDiscordAdmin = async (discordUserId: string) => {
    try {
      await api.delete(`/rooms/${room.roomId}/admins/discord/${discordUserId}`);
      toast('Discord admin removed', 'success');
      fetchAdmins();
    } catch {
      toast('Failed to remove Discord admin', 'error');
    }
  };

  // Danger zone — delete this room. Only the OWNER (game_room_admins role
  // 'owner') or a super admin may; the server re-checks both that and the typed
  // slug (DELETE /:roomId/admin/room).
  const isSuperAdmin = useMemo(() => getTokenRole() === 'super_admin', []);
  const isRoomOwner = !!viewerDiscordId
    && discordAdmins.some(a => a.role === 'owner' && a.discord_user_id === viewerDiscordId);
  const canDeleteRoom = isSuperAdmin || isRoomOwner;
  const [showDeleteRoom, setShowDeleteRoom] = useState(false);
  const [deleteRoomConfirm, setDeleteRoomConfirm] = useState('');
  const [deletingRoom, setDeletingRoom] = useState(false);
  const [deleteRoomError, setDeleteRoomError] = useState<string | null>(null);
  const deleteRoomInputRef = useRef<HTMLInputElement>(null);
  const deleteRoomConfirmed = deleteRoomConfirm.trim().toLowerCase() === room.roomSlug.toLowerCase();

  const closeDeleteRoom = () => {
    if (deletingRoom) return;
    setShowDeleteRoom(false);
    setDeleteRoomConfirm('');
    setDeleteRoomError(null);
  };

  const handleDeleteRoom = async () => {
    if (!deleteRoomConfirmed || deletingRoom) return;
    setDeletingRoom(true);
    setDeleteRoomError(null);
    try {
      await api.delete(`/rooms/${room.roomId}/admin/room`, { confirm: deleteRoomConfirm.trim() });
      toast(`Deleted ${room.roomName}`, 'success');
      navigate(isSuperAdmin ? '/admin' : '/', { replace: true });
    } catch (err) {
      setDeleteRoomError((err instanceof Error && err.message) || 'Could not delete the room. Please try again.');
      setDeletingRoom(false);
    }
  };

  const copyInviteLink = async (token: string) => {
    const url = `${window.location.origin}/invite/${token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedToken(token);
      setTimeout(() => setCopiedToken(null), 2000);
    } catch {
      toast('Failed to copy link', 'error');
    }
  };

  useEffect(() => {
    api.get<Record<string, string>>(`/rooms/${room.roomId}/settings`)
      .then(data => {
        setSettings(data);
        setBaseline({ ...data });
        // Sync global theme from settings
        // v2.133.0 — a room saved before the theme cull can still hold a
        // retired id; normalize so the page paints a theme that exists.
        const storedRoomTheme = normalizeThemeId(data.UI_THEME);
        if (storedRoomTheme && storedRoomTheme !== publicTheme) {
          setPublicTheme(storedRoomTheme);
        }
        // v2.132.0 — the legacy room-scoped `ADMIN_THEME` setting is no
        // longer read here. It used to seed the provider's "admin theme",
        // which IS the viewer's personal `/me/preferences.ui_theme`: a room
        // setting silently rewriting a person's own account preference. The
        // stored key is left alone (see DANGEROUS/hidden keys below).
        setLoading(false);
      })
      .catch(() => { toast('Failed to load settings', 'error'); setLoading(false); });
    fetchAdmins();
    fetchInvites();
    fetchRoomMembers();
  }, []);

  // ── Unsaved-changes tracking (S8) ──────────────────────────────────────
  // Baseline is captured AFTER load so the page never reads dirty on mount.
  // Dead keys are read-only (never reach the dirty set); ADMIN_PASSWORD_HASH is
  // write-only and never round-trips, so it is ignored too.
  const dirtyKeys = (() => {
    const keys = new Set([...Object.keys(baseline), ...Object.keys(settings)]);
    const out: string[] = [];
    keys.forEach(k => {
      if (DEAD_KEYS.has(k) || k === 'ADMIN_PASSWORD_HASH') return;
      if (settingChanged(k, settings, baseline)) out.push(k);
    });
    return out;
  })();
  const isDirty = dirtyKeys.length > 0;

  // Warn on browser-level navigation (tab close / refresh / address bar) while dirty.
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  // Guard in-app navigation while dirty. React Router v7 runs here in declarative
  // <BrowserRouter> mode, which has no useBlocker — so intercept clicks on in-app
  // <a> (the layout's <Link>s render to anchors) at capture phase and confirm
  // before leaving. Only active while dirty; ignores modifier/middle clicks,
  // new-tab/download anchors, hash links, and cross-origin links. (Browser
  // back/forward is not guarded — declarative mode exposes no clean hook.)
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as HTMLElement)?.closest?.('a');
      if (!anchor) return;
      if (anchor.target && anchor.target !== '_self') return;
      if (anchor.hasAttribute('download')) return;
      const rawHref = anchor.getAttribute('href');
      if (!rawHref || rawHref.startsWith('#')) return;
      let dest: URL;
      try { dest = new URL(anchor.href, window.location.origin); } catch { return; }
      if (dest.origin !== window.location.origin) return;
      if (dest.pathname === window.location.pathname && dest.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      void ask({
        title: 'Leave this page without saving?', message: 'You have unsaved changes.', confirmLabel: 'Leave page', tone: 'pink',
      }).then(leave => {
        if (!leave) return;
        setBaseline({ ...settings });
        navigate(dest.pathname + dest.search + dest.hash);
      });
    };
    document.addEventListener('click', handler, true);
    return () => document.removeEventListener('click', handler, true);
  }, [isDirty, settings, navigate, ask]);

  const handleChange = (key: string, value: string) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  /**
   * Save a few keys RIGHT NOW, without the Save bar.
   *
   * Most of this page is a form: you edit several fields, then press Save. A
   * SWITCH is not a form field — it reads as the state of the world, and an
   * admin who flips one has already made the change in their head. The owner
   * turned the old chat-responses toggle off, never pressed Save, and the bot
   * kept talking; the control lied about what the system was doing. So the
   * chat-response controls commit on interaction instead.
   *
   * `baseline` is advanced in lockstep with `settings`, which is what keeps
   * these keys out of the Save bar's dirty diff and out of the unsaved-changes
   * navigation guard. On failure BOTH are rolled back to exactly what they
   * were — including "the key was absent", which is a different state from
   * "the key is an empty string" for a setting whose absence means off.
   *
   * The POST is partial on purpose: `GameRoomSettingsService.saveMany` upserts
   * only the keys it is given, so this cannot disturb an unrelated field the
   * admin is midway through editing elsewhere on the page.
   */
  const saveSettingsNow = async (patch: Record<string, string>) => {
    const previous = new Map<string, string | undefined>();
    for (const key of Object.keys(patch)) previous.set(key, settings[key]);

    const restore = (prev: Record<string, string>) => {
      const next = { ...prev };
      for (const [key, value] of previous) {
        if (value === undefined) delete next[key]; else next[key] = value;
      }
      return next;
    };

    setSettings(prev => ({ ...prev, ...patch }));
    setBaseline(prev => ({ ...prev, ...patch }));
    try {
      await api.post(`/rooms/${room.roomId}/settings`, patch);
      toast('Saved', 'success');
    } catch {
      setSettings(restore);
      setBaseline(restore);
      toast('Could not save that change', 'error');
    }
  };

  // Smart constraints: keys to hide based on current settings
  const handleSave = async () => {
    // Confirm before saving a change to any access-affecting toggle.
    const changedDangerous = DANGEROUS_KEYS.filter(k => settingChanged(k, settings, baseline));
    if (changedDangerous.length > 0) {
      const labelFor = (k: string) =>
        TOGGLE_SETTINGS[k]?.label
        || (k === JOIN_POLICY_KEY ? JOIN_POLICY_META.label : null)
        || k;
      const labels = changedDangerous.map(labelFor).join(', ');
      // v2.39.0 — flip-to-approval gets its own explicit consequences dialog
      // instead of the generic one. v2.41.0: the approval flip no longer
      // touches the Global Scoreboard (that room-level opt-in gate was
      // removed — per-submission excludeFromGlobal governs fan-out uniformly
      // now), so this states only the view-gating consequence.
      const flippingToApproval = changedDangerous.includes(JOIN_POLICY_KEY)
        && (baseline[JOIN_POLICY_KEY] ?? 'open') !== 'approval'
        && settings[JOIN_POLICY_KEY] === 'approval';
      const message = flippingToApproval
        ? 'Switching to "Approval required" will make this room invisible to non-members (no scores, leaderboards, or other content) until a room admin approves their request.'
        : `You're changing: ${labels}. This affects how players access this room.`;
      if (!await ask({
        title: flippingToApproval ? 'Save this change?' : 'Save these changes?', message, confirmLabel: 'Save', tone: 'pink',
      })) return;
    }
    setSaving(true);
    try {
      // Strip ADMIN_PASSWORD_HASH (server rejects it here) and the dead
      // GAME_ROOM_NAME/SLUG keys (read-only; live values live in game_rooms).
      const toSave: Record<string, string> = {};
      Object.entries(settings).forEach(([k, v]) => {
        if (k === 'ADMIN_PASSWORD_HASH' || DEAD_KEYS.has(k)) return;
        toSave[k] = v;
      });
      await api.post(`/rooms/${room.roomId}/settings`, toSave);
      toast('Settings saved', 'success');
      setBaseline({ ...settings });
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

  const isIntegrationHidden = (name: Integration): boolean =>
    !isFlagOn(settings, INTEGRATION_GATE_KEYS[name]) && !revealedIntegrations.has(name);

  /** The button in place of a switched-off integration's settings. */
  const showIntegration = (name: Integration) => (
    <Button variant="secondary" size="sm" onClick={() => setRevealedIntegrations(prev => new Set(prev).add(name))}>
      Show {name} settings
    </Button>
  );

  const isSensitive = (key: string) => SENSITIVE_KEYS.some(s => key.includes(s));

  // Keys managed elsewhere (branding card, toggles, removed sections) — exclude from "Other"
  const managedKeys = new Set([
    ...CLAIMED_FIELD_KEYS,
    // Dead v1 card keys — no editor any more, but still claimed so a stored
    // value never leaks into "Other" as a raw text input. See LEGACY_CARD_KEYS.
    ...LEGACY_CARD_KEYS,
    ...Object.keys(SCOREBOARD_TOGGLES),
    ...Object.keys(KIOSK_TOGGLES),
    ...Object.keys(GAME_ROOM_TOGGLES),
    // Rendered as the Room timezone select inside the Game Room card.
    ROOM_TIMEZONE_KEY,
    // Rendered as an inline toggle inside the iScored credential card — claimed
    // here so it never leaks into the raw "Other" card.
    ...Object.keys(ISCORED_TOGGLES),
    ...Object.keys(TOGGLE_SETTINGS),
    // Minted once by the server and reused forever (AtGames expects a stable
    // device fingerprint). Claimed here so it never surfaces as a raw text
    // input in "Other" — an admin editing it would look like a new device.
    'ATGAMES_DEVICE_FP',
    // v2.39.0 — rendered as its own 2-option select, not a boolean toggle.
    JOIN_POLICY_KEY,
    // v2.80.0 — rendered as a conditional toggle beside JOIN_POLICY.
    AUTO_APPROVE_GUILD_KEY,
    // v2.213.0 - rendered as the Discord role list beside JOIN_POLICY.
    JOIN_ROLE_IDS_KEY,
    // 2026-08-17 — rendered as a toggle beside AUTO_APPROVE_GUILD_MEMBERS.
    DISCORD_REMINDERS_KEY,
    // v2.125.0 — rendered by ChatResponsesSettings inside the Discord card.
    // The v2.123.0 pair is claimed alongside the new keys because the boot
    // migration deletes those rows but a page loaded mid-upgrade would
    // otherwise leak them. ENABLE_CALLOUTS is the RETIRED global switch: no
    // editor any more, but still claimed for the same reason.
    ...CHAT_RESPONSES_KEYS, ...LEGACY_CALLOUTS_KEYS, 'ENABLE_CALLOUTS',
    // v2.217.0 (E7) - rendered by DiscordCommandPolicy inside the Discord card.
    DISCORD_COMMAND_POLICY_KEY,
    // v2.221.0 (E8) - rendered by DiscordAnnounceRoutes inside the Discord card.
    DISCORD_ANNOUNCE_ROUTES_KEY,
    // v2.225.0 (E13) - rendered by DiscordScorePosts inside the Discord card.
    DISCORD_SCORE_POSTS_ENABLED_KEY, DISCORD_SCORE_POSTS_TOP_N_KEY,
    // B31.5 - rendered by DiscordRunRecapPosts inside the Discord card.
    DISCORD_RUN_RECAPS_ENABLED_KEY,
    // Scoreboard branding (managed in inline card)
    'SCOREBOARD_BG_URL', 'SCOREBOARD_BG_MODE', 'SCOREBOARD_BG_OPACITY',
    'LOGO_URL', 'LOGO_POSITION', 'LOGO_MAX_HEIGHT', 'SCOREBOARD_LOGO_ENABLED',
    'SCOREBOARD_TITLE', 'SCOREBOARD_TITLE_STYLE', 'SCOREBOARD_TITLE_SIZE',
    // Theme (managed in Theme card), and the carpet floor switch under it (G29)
    'UI_THEME', UI_FLOOR_KEY,
    // Style-system revamp P0 (item 13) — ADMIN_THEME is managed via the Theme
    // card's "Admin Theme" select (saved through /me/preferences, not
    // handleChange), and SCOREBOARD_RANKINGS_STYLE is managed via the
    // Rankings page's Display Style control. Both leaked as raw text inputs
    // in "Other" once a room had them set.
    'ADMIN_THEME', 'SCOREBOARD_RANKINGS_STYLE',
    // Platforms (managed in Platforms card)
    'PLATFORMS',
    // v2.118.0 — the admin Leaderboard page's manual card order. A JSON blob
    // managed entirely by drag-and-drop there; surfacing it here as a raw text
    // input would invite an admin to corrupt it by hand.
    'LEADERBOARD_CARD_ORDER',
    // New style system advanced settings
    'SCOREBOARD_MIN_SCORES', 'SCOREBOARD_CARD_BG_FILL', 'SCOREBOARD_CARD_SPACING',
    'SCOREBOARD_TITLE_FONT_SIZE', 'SCOREBOARD_RANKINGS_STICKY',
    'SCOREBOARD_QR_SIZE', 'SCOREBOARD_QR_POSITION', 'SCOREBOARD_QR_OFFSET_PX',
    'SCOREBOARD_QR_OVERLAP_PX', 'SCOREBOARD_GAME_TITLE_STYLE',
    'SCOREBOARD_MOBILE_VERTICAL', 'SCOREBOARD_MOBILE_SCALE',
    // New style system core keys
    'SCOREBOARD_STYLE', 'SCOREBOARD_THEME', 'SCOREBOARD_MAX_SCORES', 'SCOREBOARD_SHOW_TIMER',
    // v2.106.0 — showcase podium look (holo-steps default; pyramid/chip pinnable)
    'SCOREBOARD_PODIUM_VARIANT',
    // v2.56.0 — the room-level pick-award gate was removed (winner-picks is a
    // per-tournament setting now). Migration 126 deletes the rows, but a room
    // whose settings were cached/read before that must not surface the dead key
    // as a raw text input in the "Other" card.
    'ENABLE_GAME_PICK_AWARD',
    // Style-system revamp P0 (item 3) — the "Global Card Styles" admin card
    // was unreachable dead UI (CATEGORIES has no such key) and has been
    // deleted; these 4 color/CSS keys still exist on the backend for legacy
    // rooms read by deriveCardProps until Phase 1 retires that path, so they
    // must stay hidden from "Other" rather than surface as raw text inputs.
    'GLOBAL_CARD_CSS_TITLE', 'GLOBAL_CARD_CSS_SCORES', 'GLOBAL_CARD_CSS_BOX', 'GLOBAL_CARD_BG_COLOR',
  ]);
  const uncategorizedKeys = Object.keys(settings).filter(k => !managedKeys.has(k));

  /** One on/off setting from the maps above, staged for the Save bar. */
  const switchRow = (key: string, { label, description, defaultOn }: { label: string; description: string; defaultOn?: boolean }) => {
    const isOn = settings[key] !== undefined ? settings[key] === 'true' : !!defaultOn;
    return (
      <SettingSwitchRow key={key} label={label} help={description}>
        <Switch checked={isOn} onChange={on => handleChange(key, String(on))} label={label} />
      </SettingSwitchRow>
    );
  };

  /** One text setting, staged for the Save bar. A stored secret arrives masked and is never shown. */
  const textField = (key: string, props: { type?: string; min?: string; max?: string; step?: string; placeholder?: string } = {}) => {
    const value = settings[key] ?? '';
    const masked = isMaskedSecret(value);
    const secret = isSensitive(key);
    return (
      <TextInput
        key={key}
        id={`setting-${key}`}
        label={SETTING_LABELS[key]?.label ?? key}
        hint={SETTING_LABELS[key]?.description}
        type={masked || (secret && !revealed.has(key)) ? 'password' : 'text'}
        autoComplete={secret || masked ? 'new-password' : 'off'}
        value={masked ? '' : value}
        placeholder={masked ? MASKED_PLACEHOLDER : undefined}
        onChange={e => handleChange(key, e.target.value)}
        action={masked
          ? { label: 'Remove', title: 'Remove this stored secret', onClick: () => handleChange(key, '') }
          : secret ? { label: revealed.has(key) ? 'Hide' : 'Show', onClick: () => toggleReveal(key) } : undefined}
        {...props}
      />
    );
  };

  const adminsPanel = (
    <Panel wide title="Admins">
      <p className="text-muted text-sm mb-1">
        Manage admin accounts for this game room.
      </p>
      {/* v2.49.1 — pointer only; ban management lives on the dedicated Members
          page now (docs/contracts/members-admin-move-contract.md), not here. */}
      <p className="text-muted text-sm mb-4">
        Managing players (including bans)? See{' '}
        <Link to={`/${room.roomSlug}/admin/members`} className="text-neon-cyan hover:underline">Members</Link>.
      </p>

      {/* Discord Admins */}
      <p className="text-sm font-semibold text-primary mb-1">Discord Admins</p>
      <p className="text-xs text-faint mb-3">Log in via Discord OAuth — no password needed.</p>
      {discordAdmins.length > 0 ? (
        <div className="space-y-2 mb-3">
          {discordAdmins.map(admin => {
            const resolvedName = admin.display_name || admin.username;
            return (
            <div key={admin.discord_user_id} className="flex items-center justify-between gap-2 bg-raised/60 rounded px-3 py-2">
              <div className="flex items-center gap-2 min-w-0">
                <svg width="16" height="12" viewBox="0 0 71 55" fill="none" className="text-[#5865F2] flex-shrink-0">
                  <path d="M60.1045 4.8978C55.5792 2.8214 50.7265 1.2916 45.6527 0.41542C45.5603 0.39851 45.468 0.440769 45.4204 0.525289C44.7963 1.6353 44.105 3.0834 43.6209 4.2216C38.1637 3.4046 32.7345 3.4046 27.3892 4.2216C26.905 3.0581 26.1886 1.6353 25.5617 0.525289C25.5141 0.443589 25.4218 0.40133 25.3294 0.41542C20.2584 1.2888 15.4057 2.8186 10.8776 4.8978C10.8384 4.9147 10.8048 4.9429 10.7825 4.9795C1.57795 18.7309-0.943561 32.1443 0.293408 45.3914C0.299005 45.4562 0.335386 45.5182 0.385761 45.5576C6.45866 50.0174 12.3413 52.7249 18.1147 54.5195C18.2071 54.5477 18.305 54.5139 18.3638 54.4378C19.7295 52.5728 20.9469 50.6063 21.9907 48.5383C22.0523 48.4172 21.9935 48.2735 21.8676 48.2256C19.9366 47.4931 18.0979 46.6 16.3292 45.5858C16.1893 45.5041 16.1781 45.304 16.3068 45.2082C16.679 44.9293 17.0513 44.6391 17.4067 44.3461C17.471 44.2926 17.5606 44.2813 17.6362 44.3151C29.2558 49.6202 41.8354 49.6202 53.3179 44.3151C53.3935 44.2785 53.4831 44.2898 53.5502 44.3433C53.9057 44.6363 54.2779 44.9293 54.6529 45.2082C54.7816 45.304 54.7732 45.5041 54.6333 45.5858C52.8646 46.6197 51.0259 47.4931 49.0921 48.2228C48.9662 48.2707 48.9102 48.4172 48.9718 48.5383C50.038 50.6034 51.2554 52.5699 52.5959 54.435C52.6519 54.5139 52.7526 54.5477 52.845 54.5195C58.6464 52.7249 64.529 50.0174 70.6019 45.5576C70.6551 45.5182 70.6887 45.459 70.6943 45.3942C72.1747 30.0791 68.2147 16.7757 60.1968 4.9823C60.1772 4.9429 60.1437 4.9147 60.1045 4.8978ZM23.7259 37.3253C20.2276 37.3253 17.3451 34.1136 17.3451 30.1693C17.3451 26.225 20.1717 23.0133 23.7259 23.0133C27.308 23.0133 30.1626 26.2532 30.1099 30.1693C30.1099 34.1136 27.2802 37.3253 23.7259 37.3253ZM47.3178 37.3253C43.8196 37.3253 40.9371 34.1136 40.9371 30.1693C40.9371 26.225 43.7636 23.0133 47.3178 23.0133C50.9 23.0133 53.7545 26.2532 53.7018 30.1693C53.7018 34.1136 50.9 37.3253 47.3178 37.3253Z" fill="currentColor"/>
                </svg>
                {resolvedName ? (
                  <div className="min-w-0">
                    <p className="text-sm text-primary wrap-anywhere">{resolvedName}</p>
                    <p className="text-xs text-faint font-mono truncate">{admin.discord_user_id}</p>
                  </div>
                ) : (
                  <span className="font-mono text-sm text-primary truncate">{admin.discord_user_id}</span>
                )}
              </div>
              <Button
                variant="danger"
                size="xs"
                onClick={() => handleRemoveDiscordAdmin(admin.discord_user_id)}
              >
                Remove
              </Button>
            </div>
            );
          })}
        </div>
      ) : (
        <p className="text-faint text-sm mb-3">No Discord admins.</p>
      )}

      {showDiscordForm ? (
        <div className="space-y-5 mb-6">
          {/* feature/admin-users-card Task B — when the room has a linked
              Discord guild, search the whole guild (not just the room roster)
              via the admin-gated typeahead so a not-yet-a-member can be
              promoted directly. Rooms without a linked guild fall back to the
              v2.39.0 room-roster picker unchanged. */}
          {settings.DISCORD_GUILD_ID?.trim() ? (
            <GuildAdminTypeahead
              roomId={room.roomId}
              excludeIds={new Set(discordAdmins.map(a => a.discord_user_id))}
              viewerDiscordId={viewerDiscordId}
              onAdded={(member) => {
                toast(`${member.displayName || 'Admin'} added.`, 'success');
                fetchAdmins();
              }}
              onError={(message) => toast(message, 'error')}
            />
          ) : (
            /* v2.39.0 — member picker (primary flow): room members are already
               known to us, so pick from the list rather than typing a
               username/ID. Excludes users already listed as Discord admins.
               Names + avatars, provider-agnostic (member-picker admin add rider). */
            <MemberAdminPicker
              roomId={room.roomId}
              members={roomMembers}
              excludeIds={new Set(discordAdmins.map(a => a.discord_user_id))}
              onAdded={(member) => {
                toast(`${member.displayName || 'Admin'} added.`, 'success');
                fetchAdmins();
              }}
              onError={(message) => toast(message, 'error')}
            />
          )}

          <div>
            <TextInput
              id="new-discord-admin"
              label="Advanced: paste a username or ID"
              placeholder="e.g. ChuckRibbits"
              value={newDiscordUser}
              onChange={e => setNewDiscordUser(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleAddDiscordAdmin()}
              hint={<>For someone who is not in the room yet. They can log in with Discord straight away. A <code>google:*</code> id promotes a member who signs in with Google.</>}
            />
            <div className="flex gap-2 mt-3">
              <Button onClick={handleAddDiscordAdmin} disabled={addingDiscord || !newDiscordUser.trim()}>
                {addingDiscord ? 'Adding...' : 'Add Discord Admin'}
              </Button>
              <Button variant="secondary" onClick={() => setShowDiscordForm(false)} disabled={addingDiscord}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="mb-6">
          <Button onClick={() => setShowDiscordForm(true)}>Add Discord Admin</Button>
        </div>
      )}

      {/* Local Admins (username/password) — feature/admin-users-card Task A:
          creation is retired (no more "Invite Local User"), so this section
          only renders when legacy accounts already exist, purely so a room
          can still clean them up via the Remove affordance below. */}
      {localAdmins.length > 0 && (
        <>
          <p className="text-sm font-semibold text-primary mb-1">Local Admins</p>
          <p className="text-xs text-faint mb-3">Username/password accounts for users without Discord.</p>
          <div className="space-y-2 mb-3">
            {localAdmins.map(admin => (
              <div key={admin.id} className="flex items-center justify-between gap-2 bg-raised/60 rounded px-3 py-2">
                <div className="min-w-0 wrap-anywhere">
                  <span className="text-sm font-medium text-primary">{admin.display_name || admin.username}</span>
                  <span className="text-xs text-faint ml-2">@{admin.username}</span>
                </div>
                <Button
                  variant="danger"
                  size="xs"
                  onClick={() => setDeleteAdminTarget(admin)}
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
        </>
      )}

      {/* Pending invites — management-only now that creation is retired
          (Task A). The backend invite endpoints (POST/GET/DELETE
          /:roomId/admins/invites) are untouched here; they're slated for
          retirement in a later pass once no room has any pending rows left. */}
      {pendingInvites.length > 0 && (
        <div className="mb-3">
          <p className="text-sm font-semibold text-primary mb-1">Pending Invites</p>
          <div className="space-y-2">
            {pendingInvites.map(inv => (
              <div key={inv.id} className="flex flex-wrap items-center justify-between gap-2 bg-raised/60 rounded px-3 py-2">
                <div className="min-w-0">
                  <span className="text-sm text-primary">{inv.display_name}</span>
                  <span className="text-xs text-faint ml-2">
                    expires {new Date(inv.expires_at).toLocaleDateString()}
                  </span>
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => copyInviteLink(inv.token)}
                  >
                    {copiedToken === inv.token ? 'Copied!' : 'Copy Link'}
                  </Button>
                  <Button
                    variant="danger"
                    size="xs"
                    onClick={() => handleCancelInvite(inv.id)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );

  const policy = settings[JOIN_POLICY_KEY] || 'open';
  const approvalSelected = policy === 'approval';
  const autoApproveOn = settings[AUTO_APPROVE_GUILD_KEY] === 'true';
  const roleRoom = policy === 'discord_role';
  const linkedGuild = !!settings.DISCORD_GUILD_ID?.trim();
  const discordHidden = isIntegrationHidden('Discord');
  const roomTz = settings[ROOM_TIMEZONE_KEY] || DEFAULT_TIMEZONE;

  const jump: JumpItem[] = [
    { id: 'room-basics', title: 'Room', tone: 'cyan' },
    { id: 'room-look', title: 'Look', tone: 'violet' },
    { id: 'room-discord', title: 'Discord', tone: 'pink' },
    { id: 'room-sources', title: 'Score sources', tone: 'ice' },
    ...(uncategorizedKeys.length > 0 ? [{ id: 'room-other', title: 'Other', tone: 'ice' } as const] : []),
    ...(canDeleteRoom ? [{ id: 'room-danger', title: 'Danger zone', tone: 'red' } as const] : []),
  ];

  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Settings" />
        <div className="mt-6"><SkeletonRows count={6} label="Loading settings..." /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      {confirmDialog}
      {/* The Save bar stays in view; `--page-top` below keeps the jump list and
          a jumped-to title clear of it (the bar takes two lines on a phone while
          something is unsaved). */}
      <div className="sticky top-[calc(3.75rem+env(safe-area-inset-top,0px))] max-md:pointer-coarse:top-[calc(4.25rem+env(safe-area-inset-top,0px))] md:top-0 z-20 bg-deep/95 backdrop-blur-sm -mx-4 px-4 py-3 mb-6 border-b border-border/20">
        <PageTitle
          title="Settings"
          actions={<>
            {isDirty && (
              <span className="text-[13px] text-neon-amber whitespace-nowrap">
                {dirtyKeys.length} unsaved change{dirtyKeys.length === 1 ? '' : 's'}
              </span>
            )}
            <Button onClick={handleSave} disabled={saving || !isDirty}>
              {saving ? 'Saving...' : 'Save All Changes'}
            </Button>
          </>}
        />
      </div>

      <PageShell width="admin" jump={jump} className={`${isDirty ? '[--page-top:12rem]' : '[--page-top:9rem]'} md:[--page-top:5.5rem]`}>
        <PanelGroup id="room-basics" tone="cyan" title="Room" sub="Its name and clock, who gets in, and who runs it.">
          <div className="grid min-w-0 content-start gap-5">
            <Panel title="Details">
              <dl className="m-0 grid gap-4 sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-[13px] text-muted">Name</dt>
                  <dd className="m-0 text-base font-semibold text-primary wrap-anywhere">{room.roomName}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[13px] text-muted">Address</dt>
                  <dd className="m-0 text-base font-mono text-primary wrap-anywhere">/{room.roomSlug}</dd>
                </div>
              </dl>
              <p className="mt-2 mb-5 text-[13px] text-muted">Contact your server admin to rename this room.</p>
              {/* Every admin schedule, poll and round time in this room seeds from
                  this zone and is shown in it; a saved tournament keeps its own. */}
              <Select
                id="room-timezone"
                label="Room timezone"
                hint="New schedules, polls and round times use this zone. Tournaments keep the zone they were saved with."
                value={roomTz}
                onChange={e => handleChange(ROOM_TIMEZONE_KEY, e.target.value)}
              >
                {!TIMEZONES.includes(roomTz) && (
                  <option value={roomTz}>{roomTz.replace(/_/g, ' ')} ({zoneLabel(roomTz)})</option>
                )}
                {TIMEZONES.map(tz => (
                  <option key={tz} value={tz}>{tz.replace(/_/g, ' ')} ({zoneLabel(tz)})</option>
                ))}
              </Select>
            </Panel>

            <Panel title="Scores">
              <div className="space-y-5">
                {Object.entries(GAME_ROOM_TOGGLES).map(([key, meta]) => switchRow(key, meta))}
                {switchRow('GLOBAL_SCOREBOARD_ENABLED', TOGGLE_SETTINGS.GLOBAL_SCOREBOARD_ENABLED)}
              </div>
            </Panel>
          </div>

          <Panel title="Who gets in">
            <div className="space-y-5">
              {/* v2.39.0 — JOIN_POLICY (approval rooms). */}
              <Select
                id="room-join-policy"
                label={JOIN_POLICY_META.label}
                hint={JOIN_POLICY_OPTIONS.find(opt => opt.value === policy)?.help}
                value={policy}
                onChange={e => handleChange(JOIN_POLICY_KEY, e.target.value)}
              >
                {JOIN_POLICY_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </Select>
              {/* v2.80.0 — only meaningful when JOIN_POLICY is 'approval'; read
                  off the current (unsaved) select value, so it follows a change. */}
              <SettingSwitchRow
                className={approvalSelected ? '' : 'opacity-50'}
                label={AUTO_APPROVE_GUILD_META.label}
                help={<>
                  {AUTO_APPROVE_GUILD_META.description}
                  {!approvalSelected && ' (Only applies when Room visibility is set to "Approval required".)'}
                </>}
              >
                <Switch
                  checked={autoApproveOn && approvalSelected}
                  onChange={on => handleChange(AUTO_APPROVE_GUILD_KEY, String(on))}
                  label={AUTO_APPROVE_GUILD_META.label}
                  disabled={!approvalSelected}
                />
              </SettingSwitchRow>
              {/* v2.213.0 - the Discord role list: required to join a
                  'discord_role' room; on an approval room with auto-approve on
                  it narrows who is approved instantly. */}
              {(roleRoom || (approvalSelected && autoApproveOn)) && (
                <DiscordJoinRolePicker
                  roomId={room.roomId}
                  value={settings[JOIN_ROLE_IDS_KEY]}
                  onChange={v => handleChange(JOIN_ROLE_IDS_KEY, v)}
                  label={roleRoom ? 'Discord roles that can join' : 'Only auto-approve these roles'}
                  caption={roleRoom
                    ? 'People with any of these roles in your Discord server join instantly. Anyone the bot cannot check waits for you in Join Requests.'
                    : 'Leave empty to auto-approve every server member'}
                />
              )}
              {switchRow('ROOM_LISTED', TOGGLE_SETTINGS.ROOM_LISTED)}
            </div>
          </Panel>

          {adminsPanel}
        </PanelGroup>

        <PanelGroup id="room-look" tone="violet" title="Look" sub="What visitors see, on their own screens and on a TV.">
          {/* v2.132.0 — ONE room theme field. An admin's own theme is theirs
              (Display settings, Account settings), never a room setting. */}
          <Panel title="Theme">
            <ThemePicker
              id="room-default-theme"
              label="Room default theme"
              hint="What visitors see on the leaderboard, the kiosk and every public page, unless they pick their own theme in Display settings."
              value={normalizeThemeId(settings.UI_THEME) || publicTheme}
              onChange={t => {
                const newTheme = (t ?? 'dark') as ThemeId;
                handleChange('UI_THEME', newTheme);
                setPublicTheme(newTheme);
              }}
            />
            {/* G29 (v2.264.0): the room's carpet floor, saved with the rest of
                the page. `setPublicFloor` keeps the room's first-paint mirror in
                step, like `setPublicTheme` above. */}
            <FloorToggle
              scope="room"
              look="settings"
              className="mt-5"
              checked={roomFloorChoice(settings[UI_FLOOR_KEY]) === 'on'}
              onChange={on => {
                const next = on ? 'on' : 'off';
                handleChange(UI_FLOOR_KEY, next);
                setPublicFloor(next, room.roomSlug);
              }}
            />
          </Panel>

          {/* v2.116.0 (C1) — the appearance controls live on the Leaderboard
              page, where they edit against this room's REAL cards and scores.
              Only the pointer stays here; the keys stay claimed above. */}
          <Panel title="Scoreboard cards">
            <p className="text-sm text-muted mb-4">
              Card style, card theme, fine tuning and branding are on the Leaderboard page, in a panel
              beside the real scoreboard, so you see each change on your own cards before you save it.
            </p>
            <ButtonLink to={`/${room.roomSlug}/admin/leaderboard`} variant="secondary">
              <SlidersHorizontal size={14} />
              Configure display settings
            </ButtonLink>
          </Panel>

          <Panel wide title="Kiosk">
            <div className="grid gap-x-10 gap-y-5 lg:grid-cols-2">
              {Object.entries(KIOSK_TOGGLES).map(([key, meta]) => switchRow(key, meta))}
              {textField('KIOSK_REFRESH_SECONDS')}
              {textField('KIOSK_ZOOM', { type: 'number', min: '50', max: '300', step: '5', placeholder: '(uses Scoreboard Zoom)' })}
            </div>
          </Panel>
        </PanelGroup>

        <PanelGroup id="room-discord" tone="pink" title="Discord" sub="Your server, what the bot posts there, and what it answers.">
          <Panel title="Connection" wide={discordHidden}>
            <div className="space-y-5">
              {switchRow('DISCORD_ENABLED', TOGGLE_SETTINGS.DISCORD_ENABLED)}
              {switchRow('DISCORD_MENTIONS_ENABLED', TOGGLE_SETTINGS.DISCORD_MENTIONS_ENABLED)}
              {/* 2026-08-17 — default ON, so an unset room behaves as it did
                  before the setting existed. */}
              {switchRow(DISCORD_REMINDERS_KEY, { ...DISCORD_REMINDERS_META, defaultOn: true })}
              {discordHidden && showIntegration('Discord')}
            </div>
          </Panel>

          {!discordHidden && (
            <Panel title="Your server">
              <div className="space-y-5">
                {textField('DISCORD_GUILD_ID')}
                <DiscordBotInvite roomId={room.roomId} guildId={settings.DISCORD_GUILD_ID ?? ''} />
                {textField('DISCORD_ANNOUNCEMENT_CHANNEL_ID')}
                {textField('DISCORD_INVITE_URL')}
                <p className="text-[13px] leading-snug text-muted">
                  You can move to another server: change the Guild ID, then add the bot there. Wait until no
                  tournament is running, because each tournament&rsquo;s own channels still point at the old server.
                </p>
              </div>
            </Panel>
          )}

          {/* The blocks below save at once (`saveSettingsNow`), never through the
              Save bar; all but the chat responses need a linked server. */}
          {!discordHidden && linkedGuild && (
            <Panel wide title="Announcement channels">
              <DiscordAnnounceRoutes roomId={room.roomId} settings={settings} onSaveNow={saveSettingsNow} />
            </Panel>
          )}
          {!discordHidden && linkedGuild && (
            <Panel wide title="Automatic posts">
              <div className="grid items-start gap-x-10 gap-y-6 lg:grid-cols-2">
                <DiscordScorePosts settings={settings} onSaveNow={saveSettingsNow} />
                <DiscordRunRecapPosts settings={settings} onSaveNow={saveSettingsNow} />
              </div>
            </Panel>
          )}
          {/* v2.125.0 — ABSENT MEANS OFF: replying in someone else's server is a
              social choice, so this is the rare opt-in toggle. */}
          {!discordHidden && (
            <Panel wide title="Chat">
              <ChatResponsesSettings
                roomId={room.roomId}
                settings={settings}
                onSaveNow={saveSettingsNow}
                hasGuild={linkedGuild}
              />
            </Panel>
          )}
          {!discordHidden && linkedGuild && (
            <Panel wide title="Slash commands">
              <DiscordCommandPolicy roomId={room.roomId} settings={settings} onSaveNow={saveSettingsNow} />
            </Panel>
          )}
        </PanelGroup>

        <PanelGroup id="room-sources" tone="ice" title="Score sources" sub="Optional: other places this room reads scores from.">
          <Panel title="iScored" wide={!isIntegrationHidden('iScored')}>
            <div className="space-y-5">
              {switchRow('ISCORED_ENABLED', TOGGLE_SETTINGS.ISCORED_ENABLED)}
              {isIntegrationHidden('iScored') ? showIntegration('iScored') : (
                <div className="grid gap-x-10 gap-y-5 lg:grid-cols-2">
                  <div className="min-w-0 space-y-5">
                    {textField('ISCORED_USERNAME')}
                    {textField('ISCORED_PASSWORD')}
                    {textField('ISCORED_PUBLIC_URL')}
                    <IScoredCredentialsCheck />
                  </div>
                  <div className="min-w-0 space-y-5">
                    {Object.entries(ISCORED_TOGGLES).map(([key, meta]) => switchRow(key, meta))}
                    <p className="text-[13px] leading-snug text-muted">
                      Fill in all three fields: with only some of them, this room is not connected. Wait until
                      no tournament is running before you change accounts, because its games still point at
                      the old one.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </Panel>

          <Panel title="AtGames" wide={isIntegrationHidden('AtGames') !== isIntegrationHidden('iScored') || !isIntegrationHidden('AtGames')}>
            <div className="space-y-5">
              {switchRow('ATGAMES_ENABLED', TOGGLE_SETTINGS.ATGAMES_ENABLED)}
              {isIntegrationHidden('AtGames') ? showIntegration('AtGames') : (
                <div className="grid gap-x-10 gap-y-5 lg:grid-cols-2">
                  {textField('ATGAMES_EMAIL')}
                  {textField('ATGAMES_PASSWORD')}
                </div>
              )}
            </div>
          </Panel>
        </PanelGroup>

        {uncategorizedKeys.length > 0 && (
          <PanelGroup id="room-other" tone="ice" title="Other" sub="Stored settings this page has no control for.">
            <Panel wide title="Stored values">
              <div className="grid gap-5 lg:grid-cols-2">{uncategorizedKeys.map(key => textField(key))}</div>
            </Panel>
          </PanelGroup>
        )}

        {canDeleteRoom && (
          <PanelGroup id="room-danger" tone="red" title="Danger zone" sub="This cannot be undone.">
            <Panel wide title={<><AlertTriangle size={14} /> Delete this room</>}>
              <p className="text-[13px] text-muted mb-1.5">
                Deletes {room.roomName} for everyone: its tournaments, tables, boards, rankings,
                members, admins and settings. The room's page and link stop working.
              </p>
              <p className="text-[13px] text-muted mb-4">
                Scores already on the Global Scoreboard stay there. Boards on iScored are not
                touched; remove them there if you want them gone.
              </p>
              <Button
                variant="danger"
                onClick={() => { setDeleteRoomConfirm(''); setDeleteRoomError(null); setShowDeleteRoom(true); }}
              >
                <Trash2 size={14} /> Delete this room
              </Button>
            </Panel>
          </PanelGroup>
        )}
      </PageShell>

      {canDeleteRoom && (
      <Dialog
        open={showDeleteRoom}
        onOpenChange={o => { if (!o) closeDeleteRoom(); }}
        tone="red"
        label="Delete room"
        title={`Delete ${room.roomName}?`}
        sheet
        initialFocusRef={deleteRoomInputRef}
        footer={(
          <>
            <Button variant="secondary" onClick={closeDeleteRoom} disabled={deletingRoom}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={handleDeleteRoom}
              disabled={deletingRoom || !deleteRoomConfirmed}
            >
              {deletingRoom ? 'Deleting…' : <><Trash2 size={14} /> Delete room</>}
            </Button>
          </>
        )}
      >
        <p className="text-sm text-muted mb-3">
          Everything in this room is removed for every player and admin. Scores already on the
          Global Scoreboard stay there. This can't be undone.
        </p>
        <TextInput
          ref={deleteRoomInputRef}
          id="delete-room-confirm"
          label={<>Type <span className="font-mono font-semibold text-primary">{room.roomSlug}</span> to confirm.</>}
          value={deleteRoomConfirm}
          onChange={e => { setDeleteRoomConfirm(e.target.value); setDeleteRoomError(null); }}
          onKeyDown={e => { if (e.key === 'Enter') handleDeleteRoom(); }}
          placeholder={room.roomSlug}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        {deleteRoomError && (
          <p className="mt-2 text-xs ink-danger inline-flex items-center gap-1">
            <AlertCircle size={12} /> {deleteRoomError}
          </p>
        )}
      </Dialog>
      )}

      {deleteAdminTarget && (
        <ConfirmModal
          title="Remove Admin"
          message={`Are you sure you want to remove ${deleteAdminTarget.display_name || deleteAdminTarget.username}? They will no longer be able to log in.`}
          confirmLabel="Remove"
          onConfirm={handleDeleteAdmin}
          onCancel={() => setDeleteAdminTarget(null)}
        />
      )}
    </PageShell>
  );
}
