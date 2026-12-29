import { useEffect, useId, useMemo, useRef, useState } from 'react';
import ScheduleBuilder from './ScheduleBuilder';
import EventSettingsFields from './EventSettingsFields';
import { InfoTip } from './Tooltip';
import { Select, TextArea, TextInput } from './parts/Field';
import { FormErrors, FormInset, FormSection, FormSwitch, Labelled, Segments } from './tournamentFormParts';
import TournamentAnnounceRoutes from './TournamentAnnounceRoutes';
import { DEFAULT_TIMEZONE } from '../lib/timezone';
import { getSeasonErrors, type SeasonFormState } from '../lib/seasonForm';
import {
  describePollTimes,
  getPollErrors,
  POLL_LOCK_NOTE,
  POLL_MAX_OFFSET_H,
  TIE_RULE_LABEL,
  type PollFormState,
  type PollTieRule,
} from '../lib/pollForm';
import {
  ACCEL_GAIN_MAX,
  ACCEL_GAIN_MIN,
  INTEGRITY_MODE_HELP,
  INTEGRITY_MODE_LABEL,
  TILT_SENSITIVITY_MAX,
  defaultSanctionedRules,
  getIntegrityErrors,
  type IntegrityMode,
  type SanctionedRulesForm,
} from '../lib/integrityForm';
import { getDeviceDisplay, getEngineDisplay } from '../lib/scoreProvenance';
import { getPlatformRuleConflicts, engineOptionsFor, deviceOptionsFor, type AxisRules, type PlatformRules, type CleanupRule, type TournamentFormState } from './tournamentFormState';

// --- Sub-components ---

/**
 * Draft-state number input: the field can go empty while the user is
 * actively editing (deleting the last digit no longer snaps to `min`).
 * `draft === null` means "not editing" — the input renders `String(value)`
 * straight from the prop. `draft` is the user's in-progress raw text
 * (empty allowed) while typing; it commits (clamped) on blur, or reverts
 * to the last valid `value` if left empty/invalid.
 */
export function NumberStepper({ value, onChange, min = 0, max, disabled, ariaLabel }: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  /** Optional upper clamp. */
  max?: number;
  /** Locked fields (e.g. the ones a season forces) render read-only. */
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const clamp = (n: number) => (max === undefined ? Math.max(min, n) : Math.min(max, Math.max(min, n)));
  const [draft, setDraft] = useState<string | null>(null);
  // Tracks the last value *we* emitted via onChange, so the effect below
  // can tell "value changed because our own onChange echoed back" apart
  // from "value changed externally" (e.g. this stepper instance reused
  // across form opens with a new initial value) — only the latter should
  // blow away an in-progress draft.
  const lastEmitted = useRef<number | null>(null);

  useEffect(() => {
    if (lastEmitted.current !== null && value === lastEmitted.current) return;
    setDraft(null);
  }, [value]);

  const commit = () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    const parsed = parseInt(trimmed, 10);
    if (trimmed !== '' && !Number.isNaN(parsed)) {
      const clamped = clamp(parsed);
      lastEmitted.current = clamped;
      onChange(clamped);
    }
    // invalid/empty: fall through — clearing draft reverts the rendered
    // input to `value` (the last committed number), no onChange needed.
    setDraft(null);
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDraft(raw);
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const parsed = parseInt(trimmed, 10);
    if (!Number.isNaN(parsed)) {
      const clamped = clamp(parsed);
      lastEmitted.current = clamped;
      onChange(clamped);
    }
  };

  const stepBy = (delta: number) => {
    setDraft(null);
    const clamped = clamp(value + delta);
    lastEmitted.current = clamped;
    onChange(clamped);
  };

  return (
    <div className="flex items-center gap-0">
      <button type="button" onClick={() => stepBy(-1)} disabled={disabled} aria-label={ariaLabel ? `Decrease ${ariaLabel}` : undefined}
        className="part-focus min-h-11 min-w-11 cursor-pointer rounded-l border border-border bg-raised text-base font-bold text-muted transition-colors hover:border-neon-cyan hover:text-neon-cyan disabled:pointer-events-none disabled:opacity-50">−</button>
      <input type="number" min={min} max={max} value={draft ?? String(value)} onChange={handleChange} onBlur={commit} disabled={disabled} aria-label={ariaLabel}
        className="min-h-11 w-16 border-x-0 border-y border-border bg-deep px-1 text-center text-[15px] text-primary transition-colors focus-visible:relative focus-visible:z-10 disabled:opacity-50 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" />
      <button type="button" onClick={() => stepBy(1)} disabled={disabled} aria-label={ariaLabel ? `Increase ${ariaLabel}` : undefined}
        className="part-focus min-h-11 min-w-11 cursor-pointer rounded-r border border-border bg-raised text-base font-bold text-muted transition-colors hover:border-neon-cyan hover:text-neon-cyan disabled:pointer-events-none disabled:opacity-50">+</button>
    </div>
  );
}

/**
 * One axis's Must / Not-allowed chip pair. The labels are unchanged from the
 * single-control version — they tested well and ADR 0009's semantics behind
 * them have not moved; only the namespace they range over has.
 */
function AxisEditor({ axis, options, label, emptyText, onToggle }: {
  axis: AxisRules;
  options: string[];
  label: (id: string) => string;
  emptyText: string;
  onToggle: (list: 'required' | 'excluded', id: string) => void;
}) {
  return (
    <div className="space-y-3">
      <div>
        <p className="mb-2 text-sm font-semibold text-primary">
          Must be available on <span className="text-[13px] font-normal text-muted">(game must list at least one)</span>
        </p>
        <div className="flex flex-wrap gap-2 items-center">
          {options.map(id => (
            <button key={`req-${id}`} type="button" onClick={() => onToggle('required', id)}
              aria-pressed={axis.required.includes(id)}
              className={`part-focus min-h-9 cursor-pointer rounded border px-3 py-1 text-[13px] transition-colors pointer-coarse:min-h-11 ${
                axis.required.includes(id)
                  ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                  : 'bg-raised border-border text-muted hover:border-neon-cyan/50'
              }`}>{label(id)}</button>
          ))}
          {options.length === 0 && <span className="text-[13px] text-muted">{emptyText}</span>}
        </div>
      </div>
      <div>
        <p className="mb-2 text-sm font-semibold text-primary">
          Not allowed on <span className="text-[13px] font-normal text-muted">(blocks score submissions, not game selection)</span>
        </p>
        <div className="flex flex-wrap gap-2">
          {options.map(id => (
            <button key={`exc-${id}`} type="button" onClick={() => onToggle('excluded', id)}
              aria-pressed={axis.excluded.includes(id)}
              className={`part-focus min-h-9 cursor-pointer rounded border px-3 py-1 text-[13px] transition-colors pointer-coarse:min-h-11 ${
                axis.excluded.includes(id)
                  ? 'bg-neon-magenta/20 border-neon-magenta text-neon-magenta'
                  : 'bg-raised border-border text-muted hover:border-neon-magenta/50'
              }`}>{label(id)}</button>
          ))}
        </div>
      </div>
    </div>
  );
}

function PlatformRulesEditor({ platforms, rules, onChange }: {
  platforms: string[];
  rules: PlatformRules;
  onChange: (r: PlatformRules) => void;
}) {
  const id = useId();
  const conflicts = getPlatformRuleConflicts(rules);
  const engineOptions = useMemo(() => engineOptionsFor(platforms, rules), [platforms, rules]);
  const deviceOptions = useMemo(() => deviceOptionsFor(platforms, rules), [platforms, rules]);

  const toggle = (axisKey: 'engines' | 'devices') =>
    (list: 'required' | 'excluded', id: string) => {
      const current = rules[axisKey][list];
      const next = current.includes(id) ? current.filter(x => x !== id) : [...current, id];
      onChange({ ...rules, [axisKey]: { ...rules[axisKey], [list]: next } });
    };

  return (
    <div className="space-y-5">
      <div className="space-y-3 rounded bg-raised/60 p-4">
        <p className="text-sm font-semibold text-neon-cyan">
          Engines <span className="text-[13px] font-normal text-muted">what the score was played on (VPX, FX, a real machine)</span>
        </p>
        <AxisEditor
          axis={rules.engines}
          options={engineOptions}
          label={getEngineDisplay}
          emptyText="No engines configured."
          onToggle={toggle('engines')}
        />
      </div>
      <div className="space-y-3 rounded bg-raised/60 p-4">
        <p className="text-sm font-semibold text-neon-cyan">
          Devices <span className="text-[13px] font-normal text-muted">the hardware it ran on (PC, AtGames cabinet, VR headset)</span>
        </p>
        <AxisEditor
          axis={rules.devices}
          options={deviceOptions}
          label={getDeviceDisplay}
          emptyText="No devices configured."
          onToggle={toggle('devices')}
        />
      </div>
      {conflicts.length > 0 && (
        <p className="text-[13px] ink-danger" role="alert">
          {conflicts.join(', ')} can't be both required and not allowed: every submission would be rejected.
        </p>
      )}
      <TextInput
        id={`${id}-restriction-note`}
        label="Restriction note"
        hint="Shown in announcements."
        placeholder="e.g. Must be played on VPX only"
        value={rules.restrictedText}
        onChange={e => onChange({ ...rules, restrictedText: e.target.value })}
      />
    </div>
  );
}

function CleanupRuleEditor({ value, onChange, roomTimezone = DEFAULT_TIMEZONE }: { value: CleanupRule; onChange: (v: CleanupRule) => void; roomTimezone?: string }) {
  const id = useId();

  return (
    <div className="space-y-5">
      <Select
        id={`${id}-cleanup`}
        label={<>When finished games leave<InfoTip text="When finished games leave the Arcaid board: as soon as the round ends, after a number of newer ones, or at set times (e.g. weekly). They are deleted from iScored at the same moment, unless you choose 'Never delete from iScored'." /></>}
        value={value.mode}
        onChange={e => {
          const mode = e.target.value as CleanupRule['mode'];
          if (mode === 'immediate' || mode === 'never') onChange({ mode });
          else if (mode === 'retain') onChange({ mode: 'retain', count: value.count ?? 0 });
          else onChange({ mode: 'scheduled', cron: value.cron ?? '0 22 * * 3', timezone: value.timezone });
        }}
        aria-label="Completed Game Cleanup"
      >
        <option value="immediate">Hide immediately on rotation</option>
        <option value="retain">Keep last N visible</option>
        <option value="scheduled">Hide on a schedule</option>
        <option value="never">Never delete from iScored</option>
      </Select>
      {value.mode === 'never' && (
        <p className="text-sm text-muted">
          Finished games leave the Arcaid board when the round ends and stay on iScored for good. Use this when the iScored board is shared.
        </p>
      )}
      {value.mode === 'retain' && (
        <Labelled label="Finished games to keep">
          <NumberStepper value={value.count ?? 0} onChange={c => onChange({ ...value, count: c })} min={0} ariaLabel="Finished games to keep" />
        </Labelled>
      )}
      {value.mode === 'scheduled' && (
        <ScheduleBuilder
          value={{ cron: value.cron ?? '0 22 * * 3', timezone: value.timezone ?? roomTimezone }}
          onChange={s => onChange({ ...value, cron: s.cron, timezone: s.timezone })}
        />
      )}
    </div>
  );
}

/**
 * Season block (docs/season-format-plan.md §8.1, §13) — a bounded grind: N
 * tables, each table's finishing places earning Countdown points on the
 * season's ranking group. Rotation-only. As of v2.162.0 (ADR 0026) this is the
 * bound ONLY — how each table is chosen is the Game Rotation section's job
 * (winner picks, auto-pick, an admin, or Pick by poll), and a Season forces
 * nothing.
 */
function SeasonSection({ season, onChange }: {
  season: SeasonFormState;
  onChange: (s: SeasonFormState) => void;
}) {
  const patch = (p: Partial<SeasonFormState>) => onChange({ ...season, ...p });
  const errors = getSeasonErrors(season);

  return (
    <FormSection title="Season" testId="season-section">
      <FormSwitch
        label="Run as a Season"
        tip="A Season is a fixed number of tables, one per rotation. Each table's finishing places earn Countdown points that add up to season standings, scored by the season's ranking group on the Rankings page (50 for 1st by default, editable there)."
        help={season.enabled ? undefined : 'Off: this tournament rotates forever.'}
        checked={season.enabled}
        onChange={enabled => patch({ enabled })}
      />
      {season.enabled && (
        <FormInset>
          <Labelled label="Tables in the season" tip="How many tables the season runs. After the last one it stops rotating and announces the final standings.">
            <NumberStepper value={season.tableCount} onChange={v => patch({ tableCount: v })} min={1} max={200} ariaLabel="Tables in the season" />
          </Labelled>
          <FormErrors errors={errors} />
        </FormInset>
      )}
    </FormSection>
  );
}

/**
 * Pick by poll (ADR 0026) — the poll settings shown under the "Pick by poll"
 * checkbox in the Game Rotation section. The poll queue itself is run from the
 * Polls / Season panel on the Tournaments page.
 */
function PollSettings({ poll, onChange, schedule }: {
  poll: PollFormState;
  onChange: (p: PollFormState) => void;
  schedule: { cron: string; timezone: string };
}) {
  const id = useId();
  const patch = (p: Partial<PollFormState>) => onChange({ ...poll, ...p });
  const errors = getPollErrors(poll, schedule.cron);
  const echo = describePollTimes(schedule.cron, schedule.timezone, poll.opensBeforeH, poll.closesBeforeH);

  return (
    <FormInset testId="poll-settings">
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Labelled label="Poll opens (hours before rotation)" tip="When each poll opens, counted back from the rotation that starts the table it picks. 96 = Monday for a Friday rotation.">
          <NumberStepper value={poll.opensBeforeH} onChange={v => patch({ opensBeforeH: v })} min={2} max={POLL_MAX_OFFSET_H} ariaLabel="Poll opens hours before rotation" />
        </Labelled>
        <Labelled label="Poll closes (hours before rotation)" tip="When voting ends. At least 1 hour (Discord's minimum), and before the table starts so a tie can be settled in time.">
          <NumberStepper value={poll.closesBeforeH} onChange={v => patch({ closesBeforeH: v })} min={1} max={POLL_MAX_OFFSET_H} ariaLabel="Poll closes hours before rotation" />
        </Labelled>
      </div>
      <p className="text-[13px] text-muted" data-testid="poll-echo">
        {echo ?? `Each poll opens ${poll.opensBeforeH} h and closes ${poll.closesBeforeH} h before its rotation.`}
      </p>
      <Select
        id={`${id}-tie-rule`}
        label={<>Poll Tie-breaker<InfoTip text="What happens when two or more tables tie for the most votes. Admin decides: nothing is queued and the rotation waits until an admin picks one of the tied tables on the Polls panel." /></>}
        value={poll.tieRule}
        onChange={e => patch({ tieRule: e.target.value as PollTieRule })}
      >
        {(Object.keys(TIE_RULE_LABEL) as PollTieRule[]).map(r => (
          <option key={r} value={r}>{TIE_RULE_LABEL[r]}</option>
        ))}
      </Select>
      <FormErrors errors={errors} />
    </FormInset>
  );
}

/**
 * Entry (v2.179.0, W39, ADR 0033 §6). Room members (default): every member of
 * the room is in. Invited players: only the roster — the host adds players on
 * the Roster panel, and may also let players in by invite link and/or by
 * request. Both formats.
 */
function EntryField({ mode, link, request, onChange }: {
  mode: 'members' | 'invited'; link: boolean; request: boolean;
  onChange: (next: { mode?: 'members' | 'invited'; link?: boolean; request?: boolean }) => void;
}) {
  const name = useId();
  const radio = (value: 'members' | 'invited', label: string, hint: string) => (
    <label className="flex min-h-11 items-start gap-3 text-sm text-primary cursor-pointer">
      <input type="radio" name={name} className="mt-1 accent-neon-cyan" checked={mode === value} onChange={() => onChange({ mode: value })} />
      <span className="font-semibold">{label}<span className="mt-0.5 block text-[13px] font-normal text-muted">{hint}</span></span>
    </label>
  );
  return (
    <FormSection testId="entry-field" title="Entry" help="Who may play. Room members: everyone in the room is in. Invited players: only the roster; anyone else's plays go to their Global Scoreboard.">
      <div className="space-y-3" role="radiogroup" aria-label="Entry">
        {radio('members', 'Room members', 'Everyone in the room is in. No sign-up step.')}
        {radio('invited', 'Invited players', 'Only players on the roster. Add them on the Roster panel after saving.')}
      </div>
      {mode === 'invited' && (
        <FormInset>
          <FormSwitch label="Invite link" help="Anyone with the link joins the room and goes on the roster." checked={link} onChange={v => onChange({ link: v })} />
          <FormSwitch label="Players can request to join" help="You approve or decline each request on the Roster panel." checked={request} onChange={v => onChange({ request: v })} />
        </FormInset>
      )}
    </FormSection>
  );
}

/**
 * Limited attempts (v2.167.0, ADR 0029). Blank = unlimited. A positive whole
 * number turns the tournament into an Arcaid-Witness-only one (Castcade on a
 * PC, the Witness app on a cabinet): every game start counts, and manual
 * (phone / Discord) entry is refused by the server.
 */
function LimitedAttemptsField({ value, onChange, requireStart, onRequireStartChange, practiceGames, onPracticeGamesChange }: {
  value: number | null; onChange: (v: number | null) => void;
  requireStart: boolean; onRequireStartChange: (v: boolean) => void;
  /** W126 — null = players cannot pause, 0 = unlimited practice games, else games per player per table. */
  practiceGames: number | null; onPracticeGamesChange: (v: number | null) => void;
}) {
  const id = useId();
  return (
    <FormSection testId="limited-attempts" title="Limited attempts" help="Each player gets this many game starts per table. Every start counts, however it ends. Scores come only from Arcaid Witness: Castcade live mode on a PC, the Witness app on an AtGames cabinet. Phone and Discord entry are off for this tournament.">
      <TextInput
        id={`${id}-max-attempts`}
        className="sm:max-w-xs"
        label="Game starts per table"
        hint={value == null
          ? 'Blank = unlimited: players may play as often as they like and the best score counts.'
          : `Each player gets ${value} game start${value === 1 ? '' : 's'} per table. Scores come only from Arcaid Witness.`}
        type="number"
        inputMode="numeric"
        min={1}
        max={999}
        step={1}
        placeholder="Unlimited"
        aria-label="Limited attempts"
        value={value ?? ''}
        onChange={e => {
          // Blank = unlimited; anything that is not a whole number 1–999 is
          // ignored (the field keeps its last valid value).
          const raw = e.target.value;
          if (raw.trim() === '') { onChange(null); return; }
          const n = Number(raw);
          if (Number.isInteger(n) && n >= 1 && n <= 999) onChange(n);
        }}
      />
      {value != null && (
        <FormSwitch
          testId="require-attempt-start"
          label={'Players press "Start attempts" first'}
          help={requireStart
            ? 'Until a player presses Start attempts on a table (on its game page), their plays there go to the Global Scoreboard and use no attempt. Good for long rounds: warm up, then start.'
            : 'Off: every play that ends while the table is open counts and uses an attempt. Plays before the table opens never count.'}
          checked={requireStart}
          onChange={onRequireStartChange}
        />
      )}
      {/* W126 (ADR 0043) — Practice mode. Off unless the host turns it on. */}
      {value != null && (
        <div className="space-y-5" data-testid="practice-games">
          <FormSwitch
            label="Players can pause their attempts to practice"
            help={practiceGames != null
              ? 'A player presses "Pause to practice" on a table. Games they start while paused use no attempt, stay off this tournament\'s board and go to the Global Scoreboard. A game already running when they pause still counts.'
              : 'Off: every game a player starts on an open table uses an attempt.'}
            checked={practiceGames != null}
            onChange={on => onPracticeGamesChange(on ? 0 : null)}
          />
          {practiceGames != null && (
            <FormInset>
              <TextInput
                id={`${id}-practice-games`}
                className="sm:max-w-xs"
                label="Practice games per table"
                hint={practiceGames === 0
                  ? '0 = unlimited: a player may practice as much as they like while paused.'
                  : `Each player gets ${practiceGames} practice game${practiceGames === 1 ? '' : 's'} on each table, for as long as that table is open. When the last one starts, their attempts count again.`}
                type="number"
                inputMode="numeric"
                min={0}
                max={999}
                step={1}
                value={practiceGames}
                onChange={e => {
                  // A whole number 0-999; anything else is ignored (the field
                  // keeps its last valid value). Blank is not "off": the switch above is.
                  const raw = e.target.value;
                  if (raw.trim() === '') return;
                  const n = Number(raw);
                  if (Number.isInteger(n) && n >= 0 && n <= 999) onPracticeGamesChange(n);
                }}
              />
            </FormInset>
          )}
        </div>
      )}
    </FormSection>
  );
}

/**
 * v2.169.0 (W20, owner ruling 2026-10-23) — events only. What happens to a score
 * whose game the Arcaid Witness saw START before the round opened (gearing up).
 */
function WitnessFlagModeField({ value, onChange }: { value: 'prevent' | 'flag'; onChange: (v: 'prevent' | 'flag') => void }) {
  const id = useId();
  return (
    <FormSection testId="witness-flag-mode" title="Early starts">
      <Select
        id={`${id}-witness-flag-mode`}
        label={<>Games started before the round<InfoTip text="The Arcaid Witness sees when a game started. A game started before its round opened (gearing up) can be left out of the standings, or counted with a warning. Only games the Witness timed can be caught: AtGames cabinet tables with a ROM, and PC tables imported into Castcade. A no-ROM cabinet table or a PC table that was not imported reports one reading at exit and is never flagged." /></>}
        aria-label="Games started before the round"
        hint={value === 'prevent'
          ? "A game started early is shown as not counted; the player's best game started inside the round counts instead."
          : 'A game started early counts and shows a warning. Use this if a cabinet clock is known to be wrong.'}
        value={value}
        onChange={e => onChange(e.target.value === 'flag' ? 'flag' : 'prevent')}
      >
        <option value="prevent">Don't count them (recommended)</option>
        <option value="flag">Count them, with a warning</option>
      </Select>
    </FormSection>
  );
}

/**
 * W123.2 (ADR 0050) — the Midnight Madness box. Outside the Integrity section
 * on purpose: it is not a Sanctioned rule and works in Open play too.
 */
function MidnightField({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <FormSection testId="refuse-midnight" title="Midnight Madness" help="Congo, Dirty Harry, Johnny Mnemonic, Junk Yard, NBA Fastbreak and WHO dunnit can start a bonus multiball when the machine's clock, which is the player's PC or cabinet clock, passes midnight during a game. Arcaid Witness marks a game when the machine counted the bonus, or when it was in play at the device's midnight and the machine did not say the bonus never ran. A game that cannot be checked always counts. Scores typed by hand are never checked.">
      <FormSwitch
        label="Deny Midnight Madness"
        help={value
          ? "Midnight Madness games don't count here. They still use an attempt."
          : 'Off: Midnight Madness games count, with a mark.'}
        checked={value}
        onChange={onChange}
      />
    </FormSection>
  );
}

/**
 * Integrity section (v2.166.0, ADR 0027; Castcade ADR 0005) — Open play or
 * Sanctioned play, and the rule set, shown in BOTH modes (W124): Sanctioned play
 * holds a failing score out, Open play only flags it. The rules are measured by the
 * Castcade companion with every score it posts and judged by the SAME pure
 * function on the server, the companion's preflight and the runner's review
 * panel; this section only edits what that function is given. Which TABLE a
 * game requires is picked per game on the Integrity panel (Tournaments page),
 * because a tournament's games are not known when its form is filled in.
 */
function IntegritySection({ mode, rules, onModeChange, onRulesChange }: {
  mode: IntegrityMode;
  rules: SanctionedRulesForm;
  onModeChange: (m: IntegrityMode) => void;
  onRulesChange: (r: SanctionedRulesForm) => void;
}) {
  const id = useId();
  const patch = (p: Partial<SanctionedRulesForm>) => onRulesChange({ ...rules, ...p });
  const errors = getIntegrityErrors(rules);
  const open = mode === 'open';

  const check = (key: keyof Pick<SanctionedRulesForm,
    'requireNamedTable' | 'requireStockPhysics' | 'requireFactoryAdjustments' | 'requireKnownBuild' | 'allowNightlyBuilds' | 'requireNudgeFilter'>,
    sanctionedLabel: string, openLabel: string, tip: string, disabled = false) => {
    const label = open ? openLabel : sanctionedLabel;
    return (
    <label className="flex min-h-9 items-center gap-2.5 cursor-pointer pointer-coarse:min-h-11">
      <input type="checkbox" checked={rules[key]} disabled={disabled} aria-label={label}
        onChange={e => patch({ [key]: e.target.checked } as Partial<SanctionedRulesForm>)}
        className="accent-neon-cyan disabled:opacity-50" />
      <span className="text-sm text-primary">{label}</span>
      <InfoTip text={tip} />
    </label>
    );
  };

  /** A number rule's own switch: off is 0 on the wire, which the server skips. */
  const limit = (key: 'minTiltSensitivity' | 'maxAccelGain', label: string, tip: string) => (
    <label className="mb-1.5 flex min-h-9 items-center gap-2.5 cursor-pointer pointer-coarse:min-h-11">
      <input type="checkbox" checked={rules[key] > 0} aria-label={label}
        onChange={e => patch({ [key]: e.target.checked ? defaultSanctionedRules[key] : 0 } as Partial<SanctionedRulesForm>)}
        className="accent-neon-cyan" />
      <span className="text-sm text-primary">{label}</span>
      <InfoTip text={tip} />
    </label>
  );

  return (
    <FormSection testId="integrity-section" title="Integrity" help="How strictly a Castcade-reported score has to match this tournament's conditions before it lands on its board. Conditions are measured on the player's PC and sent with every score in both modes; only Sanctioned play holds a failing score out, and it refuses typed scores. In Open play a failing score counts and is marked Flagged. Room boards never filter or re-rank on a verdict.">
      <div>
        <Segments
          label="Integrity"
          options={(['open', 'sanctioned'] as const).map(m => ({ value: m, label: INTEGRITY_MODE_LABEL[m] }))}
          value={mode}
          onChange={onModeChange}
        />
        <p className="mt-2 text-[13px] text-muted">{INTEGRITY_MODE_HELP[mode]}</p>
      </div>

        <FormInset testId="integrity-rules">
          {open && <h5 className="text-sm font-semibold text-primary">Flag on these</h5>}
          <p className="text-[13px] text-muted">
            {open
              ? 'A Castcade score that fits a ticked line still counts, and is marked Flagged on the board. Untick a line to stop flagging on it. Cabinet scores and typed scores are never flagged by these rules. A change applies to new scores only.'
              : 'These rules apply to every game in the tournament.'}
            {' '}Pick the required table for each game on the Integrity panel once the tournament has games.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2">
            {check('requireNamedTable', 'Require the named table', 'Not the named table',
              'The score must come from the table named for the game on the Integrity panel. With no table named for a game, this rule is skipped for it.')}
            {check('requireStockPhysics', 'Require stock physics', 'Physics not stock',
              'No physics-set override on the table file, no flipper physics override, and no difficulty override from the in-game tweak menu.')}
            {check('requireFactoryAdjustments', 'Require factory adjustments', 'Adjustments not factory',
              'ROM machine adjustments at factory values; Free Play is allowed by default')}
            {check('requireKnownBuild', 'Require a known build', 'Not a known build',
              'Any VPX from 10.8.0 and any VPinMAME from 3.6.0 pass (official, Panasony, the Castcade build, self-compiled); nightlies pass when allowed; an older build, or one that reports no version, needs its SHA-256 blessed here')}
            {check('allowNightlyBuilds', 'Allow nightly builds', 'Don\'t flag nightly builds',
              'A build Castcade names a nightly passes the known-build rule. Off = a nightly is flagged; every other VPX from 10.8.0 and VPinMAME from 3.6.0 still passes.', !rules.requireKnownBuild)}
            {check('requireNudgeFilter', 'Require the nudge filter', 'Nudge filter off',
              'VPX\'s EnableNudgeFilter must be on. Off by default: the 10.8.0 filter blocks little, and many players never touch it.')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              {limit('minTiltSensitivity', open ? 'Tilt sensitivity below' : 'Set a minimum tilt sensitivity',
                'VPX Keys/Nudge setting, 1 to 1000; higher tilts sooner; VPX default 400. Only checked while the accelerometer is on.')}
              {rules.minTiltSensitivity > 0 && (
                <NumberStepper value={rules.minTiltSensitivity} onChange={v => patch({ minTiltSensitivity: v })}
                  min={1} max={TILT_SENSITIVITY_MAX} ariaLabel="Minimum tilt sensitivity" />
              )}
            </div>
            <div>
              {limit('maxAccelGain', open ? 'Accelerometer gain above (%)' : 'Set a maximum accelerometer gain (%)',
                'VPX accelerometer gain in %; 150 is the VPX default. Only checked while the accelerometer is on.')}
              {rules.maxAccelGain > 0 && (
                <NumberStepper value={rules.maxAccelGain} onChange={v => patch({ maxAccelGain: v })}
                  min={ACCEL_GAIN_MIN} max={ACCEL_GAIN_MAX} ariaLabel="Maximum accelerometer gain" />
              )}
            </div>
          </div>
          <TextInput
            id={`${id}-adjustments-allowed`}
            label={<>Allowed adjustments<InfoTip text="Machine adjustment labels (as the ROM names them) that may differ from factory without failing the factory-adjustments rule. Comma-separated, case-insensitive." /></>}
            aria-label="Allowed adjustments"
            placeholder="e.g. Free Play, Balls Per Game"
            value={rules.adjustmentsAllowed}
            onChange={e => patch({ adjustmentsAllowed: e.target.value })}
            disabled={!rules.requireFactoryAdjustments}
          />
          <TextArea
            id={`${id}-blessed-hashes`}
            rows={2}
            label={<>Blessed build hashes<InfoTip text="SHA-256 of a VPX older than 10.8.0, a VPinMAME older than 3.6.0, or a build that reports no version, that you accept for this tournament. One per line; the Castcade Status page shows a player's build hash." /></>}
            aria-label="Blessed build hashes"
            placeholder="One SHA-256 (64 hex characters) per line"
            value={rules.blessedBuildHashes}
            onChange={e => patch({ blessedBuildHashes: e.target.value })}
            disabled={!rules.requireKnownBuild}
            spellCheck={false}
          />
          <FormErrors errors={errors} />
        </FormInset>
    </FormSection>
  );
}

// --- Main Form Component ---

interface TournamentFormFieldsProps {
  state: TournamentFormState;
  set: <K extends keyof TournamentFormState>(field: K, value: TournamentFormState[K]) => void;
  /**
   * The room's catalogue platform ids (legacy namespace, from
   * `GET /:roomId/platforms/available`). The rule editor derives its engine and
   * device chip lists from these — the catalogue is still a legacy-id list, so
   * this stays the input even though the rules no longer are.
   */
  platforms: string[];
  /** Room id — the round editor's game-name autocomplete needs it. */
  roomId?: string;
  /**
   * Round numbers already ACTIVE or COMPLETED, rendered read-only. The server
   * refuses to change them (`ROUND_LOCKED`); showing them as editable would
   * invite a save that can only fail.
   */
  lockedRounds?: number[];
  /**
   * The room's default timezone (`ROOM_TIMEZONE`). Seeds the cleanup schedule
   * when the rule carries no zone of its own.
   */
  roomTimezone?: string;
  /**
   * W33 (owner ruling 2026-10-25): an existing tournament's format can't be
   * changed — the server answers 409 FORMAT_LOCKED. The edit modal sets this
   * so the toggle reads as fixed rather than inviting a save that fails.
   */
  formatLocked?: boolean;
}

export default function TournamentFormFields({ state, set, platforms, roomId, lockedRounds, roomTimezone = DEFAULT_TIMEZONE, formatLocked = false }: TournamentFormFieldsProps) {
  const id = useId();

  const isEvent = state.format === 'event';
  // Pick by poll forces these on the server (TournamentService, ADR 0026) —
  // show the forced values, locked, rather than the admin's own (which return
  // if it is turned off). A Season alone forces nothing.
  const pollOn = !isEvent && state.poll.enabled;
  // 'Announcements' select — see the comment at its JSX. Only meaningful while
  // the admin is mid-edit (picked Customize but set no row yet); the stored
  // values are always state.channel + state.announceRoutes.
  const [announceMode, setAnnounceMode] = useState<'default' | 'custom' | 'none' | null>(null);
  const hasRouteOverrides = Object.values(state.announceRoutes ?? {}).some(v => !!v);
  const derivedAnnounceMode: 'default' | 'custom' | 'none' = state.channel === 'none'
    ? 'none'
    : (state.channel !== '' || hasRouteOverrides) ? 'custom' : 'default';
  // The stored values decide whenever they say something; the local pick only
  // matters for "Customize" with no row set yet.
  const currentAnnounceMode = derivedAnnounceMode === 'default' && announceMode === 'custom' ? 'custom' : derivedAnnounceMode;

  return (
    <>
      <Labelled
        label="Format"
        tip="Rotation runs forever: one game at a time, rotating on a schedule, the winner picking next. Event is a single night: rounds with exact start and end times, an optional check-in list, and a final result. Scores outside a round's window are refused."
        hint={(
          <>
            {formatLocked && <>The format can't be changed after a tournament is created. To switch, create a new tournament. </>}
            {isEvent
              ? 'Time-boxed rounds on the server clock. Scores before a round opens or after it closes are refused.'
              : 'Runs continuously: the winner picks the next game and the schedule rotates it.'}
          </>
        )}
      >
        <Segments
          label="Format"
          options={[{ value: 'rotation', label: 'Rotation' }, { value: 'event', label: 'Event' }]}
          value={isEvent ? 'event' : 'rotation'}
          onChange={fmt => set('format', fmt)}
          lockOthers={formatLocked}
        />
      </Labelled>
      <div className="mt-6 grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
        <TextInput id={`${id}-name`} label="Name" hint="Shown on the scoreboard and in Discord." placeholder="e.g. The Daily Grind" value={state.name} onChange={e => set('name', e.target.value)} />
        <TextInput id={`${id}-tag`} label="Tag" hint="A short code, also the iScored game tag. One per tournament." placeholder="e.g. DG, WG-VPXS" value={state.tag} onChange={e => set('tag', e.target.value)} />
        <Select id={`${id}-mode`} label="Mode" hint="Pinball says table and grind; Video Game says game and tournament." value={state.mode} onChange={e => set('mode', e.target.value)}>
          <option value="pinball">Pinball</option>
          <option value="videogame">Video Game</option>
        </Select>
          {/* v2.140.0 — an EMPTY channel falls back to the room's announcement
              channel, so before this select there was no way to run a QUIET
              tournament in a room that has one: the owner's AtGames test event
              posted straight into the live Daily Grind channel. 'none' is a
              sentinel the shared resolver recognises, stored in the same
              column. v2.226.0 (E16) — 'Customize per category' writes
              discord_announce_routes (one entry per kind, 'none' allowed),
              which beats the catch-all; a legacy specific catch-all channel
              shows as Customize with a caption. announceMode overrides the
              derivation only while the admin is mid-edit. */}
          <Select
            id={`${id}-announcements`}
            label={<>Announcements<InfoTip text="Where this tournament's Discord announcements go. 'Room defaults' follows the room's Announcement channels; 'Don't post' keeps this tournament off Discord entirely, the right choice for a test run in a live room; 'Customize per category' picks a channel (or Don't post) for each kind of post." /></>}
            aria-label="Announcements"
            data-testid="tournament-announce-mode"
            value={currentAnnounceMode}
            onChange={e => {
              const v = e.target.value as 'default' | 'custom' | 'none';
              setAnnounceMode(v);
              if (v === 'default') { set('channel', ''); set('announceRoutes', {}); }
              else if (v === 'none') { set('channel', 'none'); set('announceRoutes', {}); }
              else if (state.channel === 'none') set('channel', '');
            }}
          >
            <option value="default">Room defaults</option>
            <option value="none">Don't post to Discord</option>
            <option value="custom">Customize per category</option>
          </Select>
      </div>
      {currentAnnounceMode === 'custom' && (
        <TournamentAnnounceRoutes
          roomId={roomId}
          catchAll={state.channel}
          routes={state.announceRoutes ?? {}}
          onChange={routes => set('announceRoutes', routes)}
        />
      )}
      <div className="mt-5 grid grid-cols-1 gap-x-8 gap-y-5 sm:grid-cols-2">
        <Labelled label="Lineup Position" tip="Controls ordering on iScored. 0 = top of lineup. All games for a tournament (active + locked) are grouped together. Lower numbers appear higher.">
          <NumberStepper value={state.displayOrder} onChange={v => set('displayOrder', v)} min={0} ariaLabel="Lineup Position" />
        </Labelled>
        {!isEvent && (
          <Labelled
            label="Active Slots"
            tip="How many games can be active simultaneously. Each slot rotates independently with its own winner picking the next game."
            hint={pollOn ? 'Fixed at 1 while Pick by poll is on.' : undefined}
          >
            <NumberStepper value={pollOn ? 1 : state.maxActiveGames} onChange={v => set('maxActiveGames', v)} min={1} disabled={pollOn} ariaLabel="Active Slots" />
          </Labelled>
        )}
      </div>

      {/* An event's rounds ARE its schedule and its rotation, so the rotation,
          schedule and cleanup controls below are not merely irrelevant here —
          showing them would imply a second, competing clock. */}
      {isEvent && (
        <EventSettingsFields
          state={state.event}
          onChange={e => set('event', e)}
          roomId={roomId}
          lockedRounds={lockedRounds}
        />
      )}

      {!isEvent && (
        <FormSection title="Game Rotation" help="Controls how games are selected after a game completes.">
          <FormSwitch
            label="Winner picks next game"
            tip="When enabled, the winner of a completed game gets a pick window to choose the next game. Runner-up gets a window if the winner doesn't pick."
            checked={pollOn ? false : state.winnerPicks} disabled={pollOn} onChange={v => set('winnerPicks', v)}
          />
          <FormSwitch
            label="Auto-pick if no selection"
            tip="When enabled, the system automatically picks and activates a random eligible game if no one picks. If winner picks is disabled, auto-pick happens immediately after rotation."
            checked={pollOn ? false : state.autoPick} disabled={pollOn} onChange={v => set('autoPick', v)}
          />
          <FormSwitch
            label="Pick by poll"
            tip="The community picks each next table in a poll Arcaid posts to Discord and the room page. You curate the candidates on the Polls panel (Tournaments page); the winner is queued when the poll closes."
            help={pollOn ? POLL_LOCK_NOTE : undefined}
            checked={state.poll.enabled} onChange={v => set('poll', { ...state.poll, enabled: v })}
          />
          {pollOn && <PollSettings poll={state.poll} onChange={p => set('poll', p)} schedule={state.schedule} />}
          {!pollOn && !state.winnerPicks && state.autoPick && (
            <p className="text-[13px] text-neon-amber">Games will be auto-picked immediately after completion.</p>
          )}
          {!pollOn && !state.winnerPicks && !state.autoPick && (
            <p className="text-[13px] text-neon-amber">An admin must manually activate games after completion.</p>
          )}
          {!pollOn && state.winnerPicks && (
            <FormSwitch
              label="Allow Dynasty"
              tip="When off, a winner who also won the previous round can't pick again: their pick passes on (they can still nominate or forfeit via /pick-game)."
              help="A back-to-back winner keeps pick rights."
              checked={state.allowDynasty} onChange={v => set('allowDynasty', v)}
            />
          )}
          {!pollOn && state.winnerPicks && (
            <FormSwitch
              label="Cooldown exceptions"
              help="Players can ask you to let a queued game play once before its cooldown ends. You allow or deny each request. When off, a game in cooldown can still be queued; it waits until the cooldown ends."
              checked={state.cooldownExceptions} onChange={v => set('cooldownExceptions', v)}
            />
          )}
          <div className="grid grid-cols-1 gap-x-8 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
            <Labelled
              label="Cooldown Days"
              tip="How many days before a game can be picked again for this tournament. Only that exact game waits: Pro, Premium, LE, Deluxe and Remake each count as their own game."
              hint={pollOn ? 'Fixed at 0 while Pick by poll is on.' : undefined}
            >
              <NumberStepper value={pollOn ? 0 : state.eligibilityDays} onChange={v => set('eligibilityDays', v)} min={pollOn ? 0 : 1} disabled={pollOn} ariaLabel="Cooldown Days" />
            </Labelled>
            {!pollOn && state.winnerPicks && (
              <>
                <Labelled label="Winner Window (min)" tip="Minutes the winner has to pick the next game before it passes to runner-up.">
                  <NumberStepper value={state.winnerPickWindowMin} onChange={v => set('winnerPickWindowMin', v)} min={1} ariaLabel="Winner Window (min)" />
                </Labelled>
                <Labelled label="Runner-up Window (min)" tip="Minutes the runner-up has to pick after the winner times out.">
                  <NumberStepper value={state.runnerupPickWindowMin} onChange={v => set('runnerupPickWindowMin', v)} min={1} ariaLabel="Runner-up Window (min)" />
                </Labelled>
              </>
            )}
          </div>
        </FormSection>
      )}
      {!isEvent && (
        <SeasonSection season={state.season} onChange={s => set('season', s)} />
      )}
      <FormSection title="Platform Rules" help="Two independent controls. Engines are what produced the score (VPX, FX, a real machine); devices are the hardware it ran on (PC, AtGames cabinet, VR headset). 'Must be available on' decides which games can be picked; 'Not allowed on' blocks score submissions. Both sets of rules apply together.">
        <PlatformRulesEditor platforms={platforms} rules={state.platformRules} onChange={r => set('platformRules', r)} />
      </FormSection>
      <IntegritySection
        mode={state.integrityMode}
        rules={state.sanctionedRules}
        onModeChange={m => set('integrityMode', m)}
        onRulesChange={r => set('sanctionedRules', r)}
      />
      <MidnightField value={state.refuseMidnight} onChange={v => set('refuseMidnight', v)} />
      <EntryField
        mode={state.entryMode}
        link={state.entryLink}
        request={state.entryRequest}
        onChange={next => {
          if (next.mode !== undefined) set('entryMode', next.mode);
          if (next.link !== undefined) set('entryLink', next.link);
          if (next.request !== undefined) set('entryRequest', next.request);
        }}
      />
      <LimitedAttemptsField
        value={state.maxAttempts}
        onChange={v => set('maxAttempts', v)}
        requireStart={state.requireAttemptStart}
        onRequireStartChange={v => set('requireAttemptStart', v)}
        practiceGames={state.practiceGames}
        onPracticeGamesChange={v => set('practiceGames', v)}
      />
      {isEvent && (
        <WitnessFlagModeField value={state.witnessFlagMode} onChange={v => set('witnessFlagMode', v)} />
      )}
      {!isEvent && (
        <>
          <FormSection title="Schedule" help="When maintenance runs: locks the current game, scrapes scores, picks the next game, and announces results.">
            <ScheduleBuilder value={state.schedule} onChange={s => set('schedule', s)} />
          </FormSection>
          <FormSection title="Completed Game Cleanup">
            <CleanupRuleEditor value={state.cleanupRule} onChange={r => set('cleanupRule', r)} roomTimezone={roomTimezone} />
          </FormSection>
        </>
      )}
    </>
  );
}
