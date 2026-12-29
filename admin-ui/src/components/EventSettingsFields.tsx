import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { InfoTip } from './Tooltip';
import Button from './parts/Button';
import { Select, TextInput } from './parts/Field';
import { FormSection, FormSwitch, Labelled } from './tournamentFormParts';
import { TIMEZONES } from '../lib/timezone';
import { api } from '../lib/api';
import { zoneLabel } from '../lib/timezone';
import {
    addMinutes,
    allTablesSameGame,
    DEFAULT_POINTS_TOP,
    durationMinutes,
    MAX_EVENT_TABLES,
    MAX_ROUNDS,
    MAX_TABLES_PER_ROUND,
    validateRoundDrafts,
    type EventFormState,
    type RoundDraft,
} from '../lib/eventTime';
import {
    isRankMethod,
    isRawEventMethod,
    RANK_METHOD_IDS,
    RANK_METHODS,
    RAW_EVENT_METHOD_IDS,
    RAW_EVENT_METHODS,
    type EventAggregateMethod,
} from '../lib/rankMethods';

export type { EventFormState };

/**
 * Live Event settings (v2.135.0, ADR 0017) — the fields that replace the
 * rotation controls when an admin flips the format switch.
 *
 * A rotation tournament answers "how do games rotate forever". An event answers
 * "when exactly does each round open and close, and who is allowed in". Almost
 * nothing carries over, which is why this is a separate component rather than
 * conditional fields sprinkled through `TournamentFormFields`.
 *
 * Rounds are edited as a labelled **Start + End** pair of date-time pickers
 * (v2.167.2). They were start + a minutes box until the owner configured the
 * first multi-day event (2026-10-22): "unlabelled boxes and a box at the end
 * that is the duration". The two ways to get a window wrong — an end before
 * its start, and a round that runs into the next — are caught while typing by
 * `validateRoundDrafts`; the duration is shown as a caption, never typed.
 *
 * A21 (owner 2026-12-15): a round holds any number of TABLES, all sharing the
 * round's one window, and the event is scored like the Rankings page (the same
 * four methods, from `lib/rankMethods.ts`). The raw-score methods are offered
 * only when every table is the same game, or when the saved event uses one.
 */

const inputClass = 'part-focus w-full min-h-11 px-3 py-2 bg-deep border border-border rounded text-primary placeholder-faint text-[15px] transition-colors';
const selectClass = `${inputClass} cursor-pointer`;

const fieldLabelClass = 'mb-1.5 text-[13px] font-semibold text-muted';

/** "18 h", "1 h 30 min", "25 min" — the read-only duration caption under a round. Null when the window is incomplete or not positive. */
function formatLasts(minutes: number | null): string | null {
    if (minutes == null || minutes <= 0) return null;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h === 0) return `${m} min`;
    return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
const MINUTE_STEPS = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));

/**
 * Date + hour + minute, replacing the native `datetime-local` control.
 *
 * v2.140.0, owner field report: Chrome's datetime-local time WHEEL skips
 * values when scrolled (10..14 then 17..) and only the arrow keys worked. A
 * date input's calendar is fine — it is only the time half that is broken —
 * so the time becomes two plain selects. Minutes step by 5 (a round starting
 * at :07 is nobody's plan), but a stored off-step value renders as itself
 * rather than snapping — editing an existing event must not silently move a
 * round.
 *
 * Picking a date before a time gets 20:00 — an evening default the host was
 * about to change anyway beats emitting a half-formed value the validators
 * would bounce.
 */
export function DateTimeField({ value, onChange, disabled, invalid, label }: {
    value: string;
    onChange: (v: string) => void;
    disabled?: boolean;
    invalid?: boolean;
    /** Names the date input for assistive tech ("Round 1 start date"); the hour/minute selects keep their own labels. */
    label?: string;
}) {
    const [datePart, timePart] = value ? value.split('T') : ['', ''];
    const [hh, mm] = timePart ? timePart.split(':') : ['', ''];
    const minuteOptions = mm && !MINUTE_STEPS.includes(mm) ? [...MINUTE_STEPS, mm].sort() : MINUTE_STEPS;
    const cls = `${inputClass} ${disabled ? 'opacity-60' : ''} ${invalid ? 'border-neon-coral/60' : ''}`;

    const emit = (d: string, h: string, m: string) => {
        if (!d) { onChange(''); return; }
        onChange(`${d}T${h || '20'}:${m || '00'}`);
    };

    return (
        <div className="flex flex-wrap items-center gap-1 sm:flex-nowrap">
            <input
                type="date" value={datePart} disabled={disabled}
                onChange={e => emit(e.target.value, hh, mm)}
                className={`${cls} min-w-0 basis-full sm:flex-[1.6]`}
                aria-label={label ? `${label} date` : undefined}
            />
            <select
                value={hh} disabled={disabled || !datePart}
                onChange={e => emit(datePart, e.target.value, mm)}
                className={`${cls} cursor-pointer flex-1`}
                aria-label="Hour"
            >
                {!hh && <option value="">--</option>}
                {HOURS.map(h => <option key={h} value={h}>{h}</option>)}
            </select>
            <span className="text-faint text-sm">:</span>
            <select
                value={mm} disabled={disabled || !datePart}
                onChange={e => emit(datePart, hh, e.target.value)}
                className={`${cls} cursor-pointer flex-1`}
                aria-label="Minute"
            >
                {!mm && <option value="">--</option>}
                {minuteOptions.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
        </div>
    );
}

/** One of the catalogue games that share a name ("Stern 2008", "Data East 1991"). */
interface SharedNameChoice { id: string; label: string }
interface CatalogueHit { name: string; platforms: string[]; choices: SharedNameChoice[] }

function parsePlatforms(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw !== 'string') return [];
    try { const v = JSON.parse(raw); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

/**
 * Game name with a VISIBLE list of catalogue matches (v2.233.0, A34).
 *
 * It used to be a `<datalist>`, which most phones barely show, so a host typed
 * "Arkanoid" and saved a name the catalogue does not have ("Arkanoid
 * (Pinball)" is AtGames' table) — and the round then joined nothing. The list
 * now opens under the field, AtGames tables are marked, and a name that is not
 * a catalogue game says so before the save. The server refuses it anyway
 * (`GAME_NOT_IN_CATALOGUE`); this is the early, friendly half.
 *
 * v2.339.0: when several games share the name ("Batman"), a second field asks
 * which one. Unanswered, the server refuses the save (`GAME_NAME_SHARED`).
 */
function GameNameInput({ roomId, value, gameId, onChange, onChooseGame, invalid }: {
    roomId: string | undefined;
    value: string;
    gameId: string | null;
    onChange: (v: string) => void;
    onChooseGame: (id: string | null) => void;
    invalid?: boolean;
}) {
    const listId = useId();
    const [hits, setHits] = useState<CatalogueHit[]>([]);
    const [loaded, setLoaded] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const query = value.trim();

    // Too short to search: no suggestions, cleared in the same render.
    const resetKeyChanged = useDepsChanged([roomId, query]);
    if (resetKeyChanged && (!roomId || query.length < 2)) {
      setHits([]);
      setLoaded(null);
    }
    useEffect(() => {
        if (!roomId || query.length < 2) return;
        clearTimeout(timer.current);
        timer.current = setTimeout(async () => {
            try {
                const rows = await api.get<Array<{ name: string; platforms?: unknown; choices?: SharedNameChoice[] }>>(
                    `/rooms/${roomId}/game_library/search?q=${encodeURIComponent(query)}`,
                );
                setHits(rows.slice(0, 10).map(r => ({ name: r.name, platforms: parsePlatforms(r.platforms), choices: r.choices ?? [] })));
                setLoaded(query);
            } catch {
                // A failed lookup costs the list, nothing more: the server
                // still checks the name on save.
                setHits([]);
                setLoaded(null);
            }
        }, 250);
        return () => clearTimeout(timer.current);
    }, [roomId, query]);

    const match = hits.find(h => h.name.toLowerCase() === query.toLowerCase());
    const exact = !!match;
    const choices = match?.choices ?? [];
    const chosen = choices.some(c => c.id === gameId) ? gameId! : '';
    // Only claim "not in the catalogue" once the lookup for THIS text is back.
    const unknown = query.length >= 2 && loaded === query && !exact;

    const pick = (name: string) => { onChange(name); setOpen(false); setActive(-1); };

    return (
        <div className="relative">
            <input
                type="text" placeholder="Search the catalogue" value={value} autoComplete="off"
                role="combobox" aria-expanded={open && hits.length > 0} aria-controls={listId}
                aria-autocomplete="list"
                onChange={e => { onChange(e.target.value); setOpen(true); setActive(-1); }}
                onFocus={() => setOpen(true)}
                // Delay so a tap on a result lands before the list closes.
                onBlur={() => setTimeout(() => setOpen(false), 150)}
                onKeyDown={e => {
                    if (!open || hits.length === 0) return;
                    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => Math.min(i + 1, hits.length - 1)); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(i - 1, 0)); }
                    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(hits[active]!.name); }
                    else if (e.key === 'Escape') setOpen(false);
                }}
                className={`${inputClass} ${invalid || unknown ? 'border-neon-coral' : ''}`}
            />
            {open && hits.length > 0 && !(exact && hits.length === 1) && (
                <ul
                    id={listId} role="listbox"
                    className="absolute z-30 left-0 right-0 mt-1 max-h-72 overflow-y-auto rounded border border-border bg-surface shadow-xl shadow-black/40"
                >
                    {hits.map((h, i) => (
                        <li key={h.name} role="option" aria-selected={i === active}>
                            <button
                                type="button"
                                onMouseDown={e => e.preventDefault()}
                                onClick={() => pick(h.name)}
                                className={`w-full text-left px-3 py-2.5 text-sm flex items-center gap-2 hover:bg-raised ${i === active ? 'bg-raised' : ''}`}
                            >
                                <span className="text-primary min-w-0 break-words">{h.name}</span>
                                {h.platforms.includes('atgames_native') && (
                                    <span className="ml-auto shrink-0 text-xs px-1.5 py-0.5 rounded border border-neon-cyan/40 text-neon-cyan">AtGames</span>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {unknown && (
                <p className="mt-1.5 text-[13px] ink-danger">
                    Not a catalogue game. Pick one from the list{hits.length === 0 ? ' (try fewer letters)' : ''}.
                </p>
            )}
            {choices.length > 1 && (
                <label className="block mt-2">
                    <span className={`mb-1.5 block text-[13px] ${chosen ? 'text-muted' : 'ink-danger'}`}>
                        {choices.length} games are called {match!.name}. Which one?
                    </span>
                    <select
                        value={chosen} onChange={e => onChooseGame(e.target.value || null)}
                        className={`${selectClass} ${chosen ? '' : 'border-neon-coral'}`}
                    >
                        <option value="">Choose the game</option>
                        {choices.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                </label>
            )}
        </div>
    );
}

interface EventSettingsFieldsProps {
    state: EventFormState;
    onChange: (next: EventFormState) => void;
    roomId?: string;
    /**
     * Round numbers that are already ACTIVE or COMPLETED. They are rendered
     * read-only: the server refuses to change them (`ROUND_LOCKED`), because
     * rewriting a live round's window would retroactively invalidate scores the
     * submission gate has already accepted.
     */
    lockedRounds?: number[];
}

/** A whole number from a number field, clamped; blank reads as `blank`. */
function wholeNumber(raw: string, min: number, max: number, blank: number): number {
    if (raw.trim() === '') return blank;
    const n = Math.floor(Number(raw));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : blank;
}

export default function EventSettingsFields({ state, onChange, roomId, lockedRounds = [] }: EventSettingsFieldsProps) {
    const set = <K extends keyof EventFormState>(field: K, value: EventFormState[K]) =>
        onChange({ ...state, [field]: value });

    const errors = useMemo(
        () => validateRoundDrafts(state.rounds, state.checkinOpensLocal),
        [state.rounds, state.checkinOpensLocal],
    );

    /**
     * A brand-new form must not open shouting. Every round starts empty, so
     * validating on mount painted three red "Pick a game for this round" boxes
     * before the admin had typed anything — which reads as "you did something
     * wrong" at the exact moment they have not.
     *
     * A round's error is therefore shown once that round has been EDITED. The
     * validation itself is unchanged and still complete; this only governs when
     * it is surfaced. The save button gates on the real result either way, so a
     * never-touched empty round still cannot be saved.
     */
    const [touched, setTouched] = useState<Set<number>>(new Set());
    const markTouched = (roundNo: number) =>
        setTouched(prev => (prev.has(roundNo) ? prev : new Set(prev).add(roundNo)));
    const errorFor = (roundNo: number) => (touched.has(roundNo) ? errors[roundNo] : undefined);

    const id = useId();
    const isLocked = (roundNo: number) => lockedRounds.includes(roundNo);
    const totalTables = state.rounds.reduce((n, r) => n + r.gameNames.length, 0);

    const updateRound = (roundNo: number, patch: Partial<RoundDraft>) => {
        markTouched(roundNo);
        onChange({
            ...state,
            rounds: state.rounds.map(r => {
                if (r.roundNo !== roundNo) {
                    // "Same tables for all rounds" is applied on write rather
                    // than on read, so unticking it leaves every round with the
                    // tables it already had instead of silently reverting them.
                    return state.sameTablesForAllRounds && patch.gameNames !== undefined && !isLocked(r.roundNo)
                        ? { ...r, gameNames: [...patch.gameNames], gameIds: [...(patch.gameIds ?? [])] }
                        : r;
                }
                return { ...r, ...patch };
            }),
        });
    };

    const tablesOf = (roundNo: number) => state.rounds.find(r => r.roundNo === roundNo)?.gameNames ?? [];
    /** The tables' chosen games, padded to one per table. */
    const idsOf = (roundNo: number) => {
        const ids = state.rounds.find(r => r.roundNo === roundNo)?.gameIds;
        return tablesOf(roundNo).map((_, i) => ids?.[i] ?? null);
    };
    // Every table edit carries both lists, so a choice can never slide onto another table.
    const setTable = (roundNo: number, index: number, name: string) => {
        const same = tablesOf(roundNo)[index]?.trim().toLowerCase() === name.trim().toLowerCase();
        updateRound(roundNo, {
            gameNames: tablesOf(roundNo).map((n, i) => (i === index ? name : n)),
            gameIds: idsOf(roundNo).map((id, i) => (i === index && !same ? null : id)),
        });
    };
    const chooseGame = (roundNo: number, index: number, id: string | null) =>
        updateRound(roundNo, {
            gameNames: tablesOf(roundNo), gameIds: idsOf(roundNo).map((old, i) => (i === index ? id : old)),
        });
    const addTable = (roundNo: number) =>
        updateRound(roundNo, { gameNames: [...tablesOf(roundNo), ''], gameIds: [...idsOf(roundNo), null] });
    const removeTable = (roundNo: number, index: number) =>
        updateRound(roundNo, {
            gameNames: tablesOf(roundNo).filter((_, i) => i !== index),
            gameIds: idsOf(roundNo).filter((_, i) => i !== index),
        });

    const addRound = () => {
        const last = state.rounds[state.rounds.length - 1];
        const nextNo = state.rounds.reduce((max, r) => Math.max(max, r.roundNo), 0) + 1;
        // Default the new round to start where the previous one ends, with a
        // 5-minute changeover, and to last as long as the previous one — the
        // shape almost every multi-round night takes.
        const lastMinutes = last ? (durationMinutes(last.startLocal, last.endLocal) ?? 30) : 30;
        const start = last ? addMinutes(last.endLocal, 5) : '';
        const end = start ? addMinutes(start, Math.max(1, lastMinutes)) : '';
        onChange({
            ...state,
            rounds: [...state.rounds, {
                roundNo: nextNo,
                gameNames: state.sameTablesForAllRounds && last ? [...last.gameNames] : [''],
                gameIds: state.sameTablesForAllRounds && last ? idsOf(last.roundNo) : [null],
                startLocal: start,
                endLocal: end,
            }],
        });
    };

    const removeRound = (roundNo: number) => {
        onChange({ ...state, rounds: state.rounds.filter(r => r.roundNo !== roundNo) });
    };

    // A21: raw scores from different tables do not compare, so the raw-score
    // methods are offered only when every table is the same game — or when the
    // saved event already uses one (it must stay editable), or it is the
    // current choice.
    const sameGame = allTablesSameGame(state.rounds);
    const rawOffered = RAW_EVENT_METHOD_IDS.filter(m =>
        sameGame || isRawEventMethod(state.savedAggregateMethod) || m === state.aggregateMethod);
    const method = state.aggregateMethod;
    const methodInfo = isRankMethod(method) ? RANK_METHODS[method]
        : isRawEventMethod(method) ? RAW_EVENT_METHODS[method] : null;
    const rawMixed = isRawEventMethod(method) && !sameGame;

    return (
        <>
            <FormSection title="When" help="Round times are entered in this timezone and stored as UTC, so a schedule stays correct across daylight-saving changes.">
                <div className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
                    <Select id={`${id}-timezone`} label="Timezone" value={state.timezone} onChange={e => set('timezone', e.target.value)}>
                        {TIMEZONES.map(tz => <option key={tz} value={tz}>{tz.replace(/_/g, ' ')}</option>)}
                    </Select>
                    <Labelled
                        label={`Check-in opens (${zoneLabel(state.timezone)})`}
                        hint="Blank = as soon as the event is saved. Check-in always closes when round 1 starts; after that only an admin can add a player."
                    >
                        <DateTimeField
                            value={state.checkinOpensLocal}
                            onChange={v => set('checkinOpensLocal', v)}
                            label="Check-in opens"
                        />
                    </Labelled>
                </div>
                <FormSwitch
                    label="Require check-in before round 1"
                    help="Only players who checked in before round 1 started can post a score; an admin can add others by hand. Off: anyone in the room can play."
                    checked={state.checkinRequired}
                    onChange={v => set('checkinRequired', v)}
                />
            </FormSection>

            <FormSection testId="event-scoring" title="Scoring">
                    <div>
                        <Select
                            id={`${id}-ranking`}
                            label={<>Ranking<InfoTip text="How the tables become one result. A points method ranks each table on its own (equal scores share the place) and gives each place points, so a high-scoring table cannot drown out the others. The raw-score methods add up the scores themselves, so they are offered only when every table is the same game." /></>}
                            hint={methodInfo?.description}
                            value={method}
                            onChange={e => set('aggregateMethod', e.target.value as EventAggregateMethod)}
                        >
                            <optgroup label="Points for each table's places">
                                {RANK_METHOD_IDS.map(m => <option key={m} value={m}>{RANK_METHODS[m].label}</option>)}
                            </optgroup>
                            {rawOffered.length > 0 && (
                                <optgroup label="Raw scores (same game on every table)">
                                    {rawOffered.map(m => <option key={m} value={m}>{RAW_EVENT_METHODS[m].label}</option>)}
                                </optgroup>
                            )}
                        </Select>
                        {rawMixed && (
                            <p className="mt-2 text-[13px] text-neon-amber" data-testid="event-raw-mixed">
                                These tables are different games, and raw scores from different games do not compare fairly. A points method ranks each table on its own.
                            </p>
                        )}
                    </div>
                <div className="grid grid-cols-1 gap-x-8 gap-y-5 sm:grid-cols-2">
                    {isRankMethod(method) && (
                        <TextInput
                            id={`${id}-best-n`} type="number" min={0} max={MAX_EVENT_TABLES}
                            label="Tables that count"
                            hint={method === 'average_rank'
                                ? "Average only each player's best places, this many of them. Blank or 0 = every table they played."
                                : "Add up only each player's best tables, this many of them. Blank or 0 = every table counts."}
                            value={state.bestN > 0 ? state.bestN : ''} placeholder="All"
                            onChange={e => set('bestN', wholeNumber(e.target.value, 0, MAX_EVENT_TABLES, 0))}
                        />
                    )}
                    {method === 'average_rank' && (
                        <TextInput
                            id={`${id}-min-tables`} type="number" min={0} max={MAX_EVENT_TABLES}
                            label="Minimum tables"
                            hint="A player must play at least this many tables to be ranked; anyone with fewer is listed under the standings. Blank or 0 = they must play every table."
                            value={state.minTables > 0 ? state.minTables : ''} placeholder="Every table"
                            onChange={e => set('minTables', wholeNumber(e.target.value, 0, MAX_EVENT_TABLES, 0))}
                        />
                    )}
                    {method === 'best_game_linear' && (
                        <TextInput
                            id={`${id}-points-top`} type="number" min={0} max={1000}
                            label="Top value"
                            hint="Points for 1st place on a table. 2nd gets one less, 3rd two less, and so on down to 0."
                            value={state.pointsTop > 0 ? state.pointsTop : ''} placeholder={String(DEFAULT_POINTS_TOP)}
                            onChange={e => set('pointsTop', wholeNumber(e.target.value, 0, 1000, 0))}
                        />
                    )}
                    <Select
                        id={`${id}-tie-break`}
                        label="Tie-breaker"
                        hint={state.tieBreak === 'best_finish'
                            ? 'Whoever placed higher on any one table wins; if that ties too, their next-best finish decides.'
                            : 'Players on the same total share the place, as on the Rankings page.'}
                        value={state.tieBreak}
                        onChange={e => set('tieBreak', e.target.value === 'best_finish' ? 'best_finish' : 'none')}
                    >
                        <option value="none">Shared place</option>
                        <option value="best_finish">Best single finish</option>
                    </Select>
                    <TextInput
                        id={`${id}-end-grace`} type="number" min={0} max={600}
                        label="Late-submit grace (seconds)"
                        hint="How long after a round ends a score is still accepted. A cabinet uploads only when the player leaves the table, so 120 to 180 suits cabinets; 60 is enough for phones."
                        value={state.endGraceSec}
                        onChange={e => set('endGraceSec', Math.max(0, Math.min(600, Number(e.target.value) || 0)))}
                    />
                    <TextInput
                        id={`${id}-min-elapsed`} type="number" min={0} max={86400}
                        label="Flag scores faster than (seconds)"
                        hint="A score posted sooner than this after a round opens gets a 'fast' badge. It is a hint for you, never a rejection. 0 = off."
                        value={state.minElapsedSec}
                        onChange={e => set('minElapsedSec', Math.max(0, Number(e.target.value) || 0))}
                    />
                </div>
            </FormSection>

            <FormSection
                title={`Rounds · times in ${zoneLabel(state.timezone)}`}
                help="A round is one time window with one or more tables. Every table in a round opens and closes together, and rounds run one after another. Scores only count inside the window, on the server's clock."
            >
                <FormSwitch
                    label="Same tables for all rounds"
                    checked={state.sameTablesForAllRounds}
                    onChange={on => {
                        const first = state.rounds[0]?.gameNames ?? [''];
                        const firstIds = state.rounds[0]?.gameIds ?? [];
                        onChange({
                            ...state,
                            sameTablesForAllRounds: on,
                            rounds: on
                                ? state.rounds.map(r => (isLocked(r.roundNo) ? r : { ...r, gameNames: [...first], gameIds: [...firstIds] }))
                                : state.rounds,
                        });
                    }}
                />

                <div className="space-y-2">
                    {state.rounds.map(round => {
                        const locked = isLocked(round.roundNo);
                        const error = errorFor(round.roundNo);
                        const lasts = formatLasts(durationMinutes(round.startLocal, round.endLocal));
                        const several = round.gameNames.length > 1;
                        return (
                            <div
                                key={round.roundNo}
                                data-testid="event-round-draft"
                                className={`rounded border bg-raised/60 p-4 ${error ? 'border-neon-coral/60' : 'border-transparent'}`}
                            >
                                <div className="grid grid-cols-1 gap-x-6 gap-y-4 lg:grid-cols-2">
                                    <div className="flex min-h-9 items-center justify-between gap-3 lg:col-span-2">
                                        <h5 className="text-sm font-semibold text-primary">Round {round.roundNo}</h5>
                                        {!locked && state.rounds.length > 1 && (
                                            <Button
                                                variant="danger" size="xs" onClick={() => removeRound(round.roundNo)}
                                                aria-label={`Remove round ${round.roundNo}`}
                                            >Remove</Button>
                                        )}
                                    </div>
                                    <div>
                                        <div className={fieldLabelClass}>Starts ({zoneLabel(state.timezone)})</div>
                                        <DateTimeField
                                            value={round.startLocal} disabled={locked}
                                            onChange={v => updateRound(round.roundNo, { startLocal: v })}
                                            invalid={!!error}
                                            label={`Round ${round.roundNo} start`}
                                        />
                                    </div>
                                    <div>
                                        <div className={fieldLabelClass}>Ends ({zoneLabel(state.timezone)})</div>
                                        <DateTimeField
                                            value={round.endLocal} disabled={locked}
                                            onChange={v => updateRound(round.roundNo, { endLocal: v })}
                                            invalid={!!error}
                                            label={`Round ${round.roundNo} end`}
                                        />
                                    </div>
                                </div>

                                <div className="mt-4">
                                    <div className={fieldLabelClass}>{several ? `Tables (${round.gameNames.length})` : 'Table'}</div>
                                    <ul className="space-y-2">
                                        {round.gameNames.map((gameName, i) => (
                                            <li key={i} className="flex items-start gap-2">
                                                <div className="min-w-0 flex-1">
                                                    {locked ? (
                                                        <div className={`${inputClass} opacity-60 break-words`}>{gameName}</div>
                                                    ) : (
                                                        <GameNameInput
                                                            roomId={roomId} value={gameName}
                                                            gameId={round.gameIds?.[i] ?? null}
                                                            onChange={v => setTable(round.roundNo, i, v)}
                                                            onChooseGame={id => chooseGame(round.roundNo, i, id)}
                                                            invalid={!!error && !gameName.trim()}
                                                        />
                                                    )}
                                                </div>
                                                {!locked && several && (
                                                    <Button
                                                        variant="danger" size="sm" className="shrink-0" onClick={() => removeTable(round.roundNo, i)}
                                                        aria-label={`Remove table ${i + 1} from round ${round.roundNo}`}
                                                    >Remove</Button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                    {!locked && round.gameNames.length < MAX_TABLES_PER_ROUND && totalTables < MAX_EVENT_TABLES && (
                                        <Button variant="secondary" size="sm" className="mt-3" onClick={() => addTable(round.roundNo)}>+ Add table</Button>
                                    )}
                                </div>

                                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                                    {lasts && (
                                        <span className="text-muted">
                                            Lasts {lasts}{several ? ' · every table in this round shares this window' : ''}
                                        </span>
                                    )}
                                    {locked && (
                                        <span className="text-neon-amber">
                                            This round has already started: its tables and window are fixed.
                                        </span>
                                    )}
                                    {error && <span className="ink-danger">{error}</span>}
                                </div>
                            </div>
                        );
                    })}
                </div>

                {state.rounds.length < MAX_ROUNDS && totalTables < MAX_EVENT_TABLES && (
                    <Button variant="secondary" size="sm" onClick={addRound}>+ Add round</Button>
                )}
            </FormSection>
        </>
    );
}
