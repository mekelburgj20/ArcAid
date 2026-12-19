import { useReducer } from 'react';
import { defaultEventState, type EventFormState } from '../lib/eventTime';
import type { TournamentAnnounceRoutes as AnnounceRoutesState } from '../lib/announceRoutes';
import { DEFAULT_TIMEZONE } from '../lib/timezone';
import { defaultSeasonState, type SeasonFormState } from '../lib/seasonForm';
import { defaultPollState, type PollFormState } from '../lib/pollForm';
import { defaultSanctionedRules, type IntegrityMode, type SanctionedRulesForm } from '../lib/integrityForm';
import {
  CANONICAL_DEVICES,
  LEGACY_PLATFORM_MAP,
  UNKNOWN,
  devicesForEngine,
  enginesFromLegacyPlatforms,
  getDeviceDisplay,
  getEngineDisplay,
  mapLegacyPlatform,
  normalizeProvenanceToken,
} from '../lib/scoreProvenance';

// The tournament form's state, defaults, parsers and platform-rule helpers,
// apart from the form itself (`TournamentForm.tsx`) for React Fast Refresh (X8).

// --- Types ---

/**
 * `tournaments.platform_rules` — ADR 0016 P2 §2's two-axis shape. Mirrors
 * `TournamentRules` in `src/utils/platformRules.ts`.
 *
 * Each axis keeps ADR 0009's orthogonal pair unchanged:
 *   `required` — "Must be available on": GAME eligibility only, never a picker filter.
 *   `excluded` — "Not allowed on": SUBMISSION filter only, never affects eligibility.
 */
export interface AxisRules {
  required: string[];
  excluded: string[];
}

export interface PlatformRules {
  engines: AxisRules;
  devices: AxisRules;
  restrictedText: string;
}

export interface CleanupRule {
  mode: 'immediate' | 'retain' | 'scheduled' | 'never';
  count?: number;
  cron?: string;
  timezone?: string;
}

export type TournamentFormat = 'rotation' | 'event';

export interface TournamentFormState {
  name: string;
  tag: string;
  mode: string;
  /**
   * v2.135.0 (ADR 0017). 'rotation' is every tournament that existed before the
   * Live Event format — a perpetual cron-rotated slot machine. 'event' is
   * time-boxed: N scheduled rounds, an optional check-in roster, a frozen
   * result, and NO cron at all.
   *
   * The two formats' scheduling is mutually exclusive, so flipping this swaps
   * whole sections of the form rather than adding fields to it.
   */
  format: TournamentFormat;
  /** Only meaningful when `format === 'event'`. */
  event: EventFormState;
  /** `discord_channel_id`: '' = room routes, 'none' = don't post, else a (legacy) catch-all channel. */
  channel: string;
  /** v2.226.0 (E16) — `discord_announce_routes` per kind: '' / 'none' / a channel id. */
  announceRoutes: AnnounceRoutesState;
  displayOrder: number;
  maxActiveGames: number;
  winnerPicks: boolean;
  autoPick: boolean;
  eligibilityDays: number;
  /** A6: players may ask an admin to allow a queued game in cooldown once. Off by default. */
  cooldownExceptions: boolean;
  winnerPickWindowMin: number;
  runnerupPickWindowMin: number;
  /** Next-win disposition (ROADMAP, locked 2026-08-09) — default ON = today's
   *  behavior (a winner may take the same slot back-to-back). OFF blocks
   *  their own 'use-my-queue' path on a repeat win; nominate/forfeit via
   *  `/pick-game` still work either way. */
  allowDynasty: boolean;
  platformRules: PlatformRules;
  cleanupRule: CleanupRule;
  schedule: { cron: string; timezone: string };
  /**
   * Season block (docs/season-format-plan.md §3.1) — the bound only. Only
   * meaningful when `format === 'rotation'`. Forces nothing (ADR 0026).
   */
  season: SeasonFormState;
  /**
   * Pick by poll (ADR 0026) — a Game Rotation method. Only meaningful when
   * `format === 'rotation'`. Forces winner picks + auto-pick off, one active
   * slot and a 0-day cooldown on the server, so the form shows those locked
   * while it is on (the admin's own values come back if it is switched off).
   */
  poll: PollFormState;
  /**
   * Integrity mode (v2.166.0, ADR 0027; Castcade ADR 0005). Open play (the
   * default, every tournament before this) accepts any table of the game;
   * Sanctioned play names the table and adds fairness rules that gate ONLY the
   * auto-ingest into this tournament. Boards stay badge-never-gate either way.
   */
  integrityMode: IntegrityMode;
  /** Kept (and sent) in both modes so a tuned rule set survives a switch. */
  sanctionedRules: SanctionedRulesForm;
  /**
   * W123.2 (ADR 0050) — keep midnight games off this tournament's board. A
   * switch of its own, not a Sanctioned rule: both modes, both formats. Off by
   * default (such a game counts, with a mark). Always sent.
   */
  refuseMidnight: boolean;
  /**
   * Limited attempts (v2.167.0, ADR 0029): game starts per player per table.
   * null = unlimited (blank field). Always sent, so blanking it switches the
   * limit off.
   */
  maxAttempts: number | null;
  /**
   * v2.178.0 (W38, ADR 0033 §4) — "Players press Start attempts first". Off by
   * default: every play that ends inside the window counts. On: plays go to
   * the Global Scoreboard and use no attempt until the player presses Start
   * attempts for that table. Always sent; read only with a limit.
   */
  requireAttemptStart: boolean;
  /**
   * W126 (ADR 0043) — Practice mode: players may pause their attempts on a
   * table to practice. null = off (the default), 0 = unlimited practice games,
   * 1-999 = that many per player per table. Always sent; read only with a limit.
   */
  practiceGames: number | null;
  /**
   * v2.179.0 (W39, ADR 0033 §6) — who may play: every room member (default)
   * or only the roster. Always sent.
   */
  entryMode: 'members' | 'invited';
  /** W39 — players can join themselves with an invite link. */
  entryLink: boolean;
  /** W39 — players can ask to join and the host approves. */
  entryRequest: boolean;
  /**
   * v2.169.0 (W20) — events only: a score whose game the Arcaid Witness saw
   * start before the round opened. 'prevent' (default) = it does not count;
   * 'flag' = it counts with a warning badge. Always sent.
   */
  witnessFlagMode: 'prevent' | 'flag';
}

// --- Defaults ---

export const defaultPlatformRules: PlatformRules = {
  engines: { required: [], excluded: [] },
  devices: { required: [], excluded: [] },
  restrictedText: '',
};
export const defaultCleanupRule: CleanupRule = { mode: 'retain', count: 0 };

export const defaultFormState: TournamentFormState = {
  name: '',
  tag: '',
  mode: 'pinball',
  format: 'rotation',
  event: { ...defaultEventState, rounds: [...defaultEventState.rounds] },
  channel: '',
  announceRoutes: {},
  displayOrder: 0,
  maxActiveGames: 1,
  winnerPicks: true,
  autoPick: true,
  eligibilityDays: 120,
  cooldownExceptions: false,
  winnerPickWindowMin: 60,
  runnerupPickWindowMin: 30,
  allowDynasty: true,
  platformRules: { ...defaultPlatformRules },
  cleanupRule: { ...defaultCleanupRule },
  schedule: { cron: '0 0 * * *', timezone: DEFAULT_TIMEZONE },
  season: { ...defaultSeasonState },
  poll: { ...defaultPollState },
  integrityMode: 'open',
  sanctionedRules: { ...defaultSanctionedRules },
  refuseMidnight: false,
  maxAttempts: null,
  requireAttemptStart: false,
  practiceGames: null,
  entryMode: 'members',
  entryLink: false,
  entryRequest: false,
  witnessFlagMode: 'prevent',
};

/** A blank create form seeded with the ROOM's timezone (schedule + event). */
export function defaultFormStateFor(timezone: string): TournamentFormState {
  return {
    ...defaultFormState,
    event: { ...defaultFormState.event, rounds: [...defaultFormState.event.rounds], timezone },
    schedule: { ...defaultFormState.schedule, timezone },
  };
}

// --- Reducer ---

type FormAction =
  | { type: 'SET_FIELD'; field: keyof TournamentFormState; value: TournamentFormState[keyof TournamentFormState] }
  | { type: 'RESET'; state: TournamentFormState };

function formReducer(state: TournamentFormState, action: FormAction): TournamentFormState {
  switch (action.type) {
    case 'SET_FIELD':
      return { ...state, [action.field]: action.value };
    case 'RESET':
      return action.state;
  }
}

// --- Hook ---

export function useTournamentForm(initial: TournamentFormState = defaultFormState) {
  const [state, dispatch] = useReducer(formReducer, initial);
  const set = <K extends keyof TournamentFormState>(field: K, value: TournamentFormState[K]) =>
    dispatch({ type: 'SET_FIELD', field, value });
  const reset = (s: TournamentFormState = defaultFormState) => dispatch({ type: 'RESET', state: s });
  return { state, set, reset };
}

// --- Parsers ---

/**
 * A saved cadence's zone is the per-tournament override; `fallbackTimezone`
 * (the room's zone) applies only when the cadence carries none.
 */
export function parseCadence(cadenceJson: string, fallbackTimezone: string = DEFAULT_TIMEZONE): { cron: string; timezone: string } {
  try {
    const c = JSON.parse(cadenceJson);
    return { cron: c.cron || '0 0 * * *', timezone: c.timezone || fallbackTimezone };
  } catch {
    return { cron: '0 0 * * *', timezone: fallbackTimezone };
  }
}

function asTokens(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string') continue;
    const token = normalizeProvenanceToken(v);
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

/**
 * Lift a flat list of legacy platform ids onto the two axes — the FE twin of
 * `liftLegacyPlatformIds` in `src/utils/platformRules.ts`.
 *
 * `GET /:roomId/tournaments` already ships the lifted shape (TournamentService
 * re-serialises every row through `parseTournamentRules`), so in practice this
 * never fires. It exists so the form can still render a raw legacy blob if one
 * ever reaches it, rather than silently showing "no rules" for a tournament
 * that has them — which is exactly how an admin would save the restriction away.
 *
 * An id maps to an engine, a device, or BOTH (`vpxs` → vpx + atgames; `real` →
 * real + real_cabinet; every `*_vr` id → engine + vr_headset). Both halves are
 * kept: dropping the device half would widen the restriction. An unrecognised
 * id stays verbatim on the engine axis.
 */
export function liftLegacyPlatformIds(ids: string[]): { engines: string[]; devices: string[] } {
  const engines: string[] = [];
  const devices: string[] = [];
  for (const raw of ids) {
    const token = normalizeProvenanceToken(raw);
    if (!token) continue;
    const prov = LEGACY_PLATFORM_MAP[token];
    if (!prov || (prov.engine === UNKNOWN && prov.device === UNKNOWN)) {
      if (!engines.includes(token)) engines.push(token);
      continue;
    }
    if (prov.engine !== UNKNOWN && !engines.includes(prov.engine)) engines.push(prov.engine);
    if (prov.device !== UNKNOWN && !devices.includes(prov.device)) devices.push(prov.device);
  }
  return { engines, devices };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePlatformRules(json: string): PlatformRules {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ...defaultPlatformRules };
  }
  if (!isPlainObject(parsed)) return { ...defaultPlatformRules };
  const r = parsed;

  const restrictedText = typeof r.restrictedText === 'string' ? r.restrictedText : '';
  const isTwoAxis = isPlainObject(r.engines) || isPlainObject(r.devices);

  if (isTwoAxis) {
    const e = isPlainObject(r.engines) ? r.engines : {};
    const d = isPlainObject(r.devices) ? r.devices : {};
    return {
      engines: { required: asTokens(e.required), excluded: asTokens(e.excluded) },
      devices: { required: asTokens(d.required), excluded: asTokens(d.excluded) },
      restrictedText,
    };
  }

  const req = liftLegacyPlatformIds(asTokens(r.required));
  const exc = liftLegacyPlatformIds(asTokens(r.excluded));
  return {
    engines: { required: req.engines, excluded: exc.engines },
    devices: { required: req.devices, excluded: exc.devices },
    restrictedText,
  };
}

export function parseCleanupRule(raw: string | undefined): CleanupRule {
  if (!raw) return { ...defaultCleanupRule };
  try { return JSON.parse(raw); } catch { return { ...defaultCleanupRule }; }
}
/**
 * Detects ids that are simultaneously required AND excluded ON THE SAME AXIS —
 * a contradiction that admits games but rejects every submission from them.
 * Returns display labels, per axis, so the message can name what clashed.
 *
 * Deliberately per-axis: engine `fx` required + device `atgames` excluded is
 * the *intended* "FX titles, but not on cabinets" configuration, not a conflict.
 * Exported so tournament Create / Save handlers can gate on it as well.
 */
export function getPlatformRuleConflicts(rules: PlatformRules): string[] {
  const out: string[] = [];
  const collect = (axis: AxisRules, label: (id: string) => string) => {
    if (axis.required.length === 0 || axis.excluded.length === 0) return;
    const exc = new Set(axis.excluded.map(p => p.toLowerCase()));
    for (const p of axis.required) {
      if (exc.has(p.toLowerCase())) out.push(label(p));
    }
  };
  collect(rules.engines, getEngineDisplay);
  collect(rules.devices, getDeviceDisplay);
  return out;
}

/**
 * Engine chips a room can restrict on: the engines its catalogue actually
 * offers (`enginesFromLegacyPlatforms` folds `vpxs` → `vpx` etc.), plus
 * anything the tournament already has selected so an existing rule is never
 * invisible in the form it is about to be saved from.
 */
export function engineOptionsFor(platforms: string[], rules: PlatformRules): string[] {
  const out = enginesFromLegacyPlatforms(platforms).filter(e => e !== UNKNOWN);
  for (const id of [...rules.engines.required, ...rules.engines.excluded]) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Device chips: every device that can run one of the room's engines, plus any
 * device its catalogue ids name outright (`atgames`, `real` → real_cabinet),
 * plus anything already selected. Ordered by the canonical device list so the
 * chips don't reshuffle as a room's catalogue grows.
 */
export function deviceOptionsFor(platforms: string[], rules: PlatformRules): string[] {
  const found = new Set<string>();
  for (const engine of enginesFromLegacyPlatforms(platforms)) {
    if (engine === UNKNOWN) continue;
    for (const d of devicesForEngine(engine)) found.add(d);
  }
  for (const p of platforms) {
    const { device } = mapLegacyPlatform(p);
    if (device !== UNKNOWN) found.add(device);
  }
  const out = Object.keys(CANONICAL_DEVICES).filter(d => found.has(d));
  for (const id of [...rules.devices.required, ...rules.devices.excluded]) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}