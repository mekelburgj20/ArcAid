import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { InfoTip } from './Tooltip';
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

const inputClass = 'w-full px-3 py-2 bg-raised border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan transition-colors';
const selectClass = `${inputClass} cursor-pointer`;

const fieldLabelClass = 'block text-xs font-display uppercase tracking-wider text-faint mb-1';
const labelClass = 'block text-xs font-display uppercase tracking-wider text-muted mb-1.5';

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
        <div className="flex gap-1 items-center">
            <input
                type="date" value={datePart} disabled={disabled}
                onChange={e => emit(e.target.value, hh, mm)}
                className={`${cls} min-w-0 flex-[1.6]`}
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
 * v2.336.0: when several games share the name ("Batman"), a second field asks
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
                                    <span className="ml-auto shrink-0 text-[10px] px-1.5 py-0.5 rounded border border-neon-cyan/40 text-neon-cyan">AtGames</span>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {unknown && (
                <p className="text-xs text-neon-coral mt-1">
                    Not a catalogue game. Pick one from the list{hits.length === 0 ? ' (try fewer letters)' : ''}.
                </p>
            )}
            {choices.length > 1 && (
                <label className="block mt-2">
                    <span className={`block text-xs mb-1 ${chosen ? 'text-muted' : 'text-neon-coral'}`}>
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
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                    <label className={labelClass}>
                        Timezone <InfoTip text="Round times below are entered in this timezone. Stored as UTC, so a schedule stays correct across daylight-saving changes." />
                    </label>
                    <select value={state.timezone} onChange={e => set('timezone', e.target.value)} className={selectClass}>
                        {TIMEZONES.map(tz => <option key={tz} value={tz}>{tz.replace(/_/g, ' ')}</option>)}
                    </select>
                </div>
                <div>
                    <label className={labelClass}>
                        Check-in opens ({zoneLabel(state.timezone)}) <InfoTip text="Leave blank to open check-in as soon as the event is saved. Check-in always CLOSES when round 1 starts — after that only an admin can add a player." />
                    </label>
                    <DateTimeField
                        value={state.checkinOpensLocal}
                        onChange={v => set('checkinOpensLocal', v)}
                    />
                </div>
            </div>

            <div className="mb-4" data-testid="event-scoring">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="md:col-span-3">
                        <label className={labelClass} htmlFor="event-ranking">
                            Ranking <InfoTip text="How the tables become one result. A points method ranks each table on its own (equal scores share the place) and gives each place points, so a high-scoring table cannot drown out the others. The raw-score methods add up the scores themselves, so they are offered only when every table is the same game." />
                        </label>
                        <select
                            id="event-ranking"
                            value={method}
                            onChange={e => set('aggregateMethod', e.target.value as EventAggregateMethod)}
                            className={selectClass}
                        >
                            <optgroup label="Points for each table's places">
                                {RANK_METHOD_IDS.map(m => <option key={m} value={m}>{RANK_METHODS[m].label}</option>)}
                            </optgroup>
                            {rawOffered.length > 0 && (
                                <optgroup label="Raw scores (same game on every table)">
                                    {rawOffered.map(m => <option key={m} value={m}>{RAW_EVENT_METHODS[m].label}</option>)}
                                </optgroup>
                            )}
                        </select>
                        {methodInfo && <p className="text-xs text-muted mt-1">{methodInfo.description}</p>}
                        {rawMixed && (
                            <p className="text-xs text-neon-amber mt-1" data-testid="event-raw-mixed">
                                These tables are different games, and raw scores from different games do not compare fairly. A points method ranks each table on its own.
                            </p>
                        )}
                    </div>
                    {isRankMethod(method) && (
                        <div>
                            <label className={labelClass} htmlFor="event-best-n">
                                Tables that count <InfoTip text={method === 'average_rank'
                                    ? "Average only each player's best places, this many of them. Blank or 0 = every table they played."
                                    : "Add up only each player's best tables, this many of them. Blank or 0 = every table counts."} />
                            </label>
                            <input
                                id="event-best-n" type="number" min={0} max={MAX_EVENT_TABLES}
                                value={state.bestN > 0 ? state.bestN : ''} placeholder="All"
                                onChange={e => set('bestN', wholeNumber(e.target.value, 0, MAX_EVENT_TABLES, 0))}
                                className={inputClass}
                            />
                        </div>
                    )}
                    {method === 'average_rank' && (
                        <div>
                            <label className={labelClass} htmlFor="event-min-tables">
                                Minimum tables <InfoTip text="A player must play at least this many tables to be ranked; anyone with fewer is listed under the standings. Blank or 0 = they must play every table." />
                            </label>
                            <input
                                id="event-min-tables" type="number" min={0} max={MAX_EVENT_TABLES}
                                value={state.minTables > 0 ? state.minTables : ''} placeholder="Every table"
                                onChange={e => set('minTables', wholeNumber(e.target.value, 0, MAX_EVENT_TABLES, 0))}
                                className={inputClass}
                            />
                        </div>
                    )}
                    {method === 'best_game_linear' && (
                        <div>
                            <label className={labelClass} htmlFor="event-points-top">
                                Top value <InfoTip text="Points for 1st place on a table. 2nd gets one less, 3rd two less, and so on down to 0." />
                            </label>
                            <input
                                id="event-points-top" type="number" min={0} max={1000}
                                value={state.pointsTop > 0 ? state.pointsTop : ''} placeholder={String(DEFAULT_POINTS_TOP)}
                                onChange={e => set('pointsTop', wholeNumber(e.target.value, 0, 1000, 0))}
                                className={inputClass}
                            />
                        </div>
                    )}
                    <div>
                        <label className={labelClass} htmlFor="event-tie-break">
                            Tie-breaker <InfoTip text="When two players end on the same total. Shared place: they share it, as on the Rankings page. Best single finish: whoever placed higher on any one table wins; if that ties too, their next-best finish decides." />
                        </label>
                        <select
                            id="event-tie-break"
                            value={state.tieBreak}
                            onChange={e => set('tieBreak', e.target.value === 'best_finish' ? 'best_finish' : 'none')}
                            className={selectClass}
                        >
                            <option value="none">Shared place</option>
                            <option value="best_finish">Best single finish</option>
                        </select>
                    </div>
                </div>
            </div>

            <div className="mb-4 space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                    <input
                        type="checkbox" checked={state.checkinRequired}
                        onChange={e => set('checkinRequired', e.target.checked)}
                        className="accent-neon-cyan"
                    />
                    <span className="text-sm text-muted">Require check-in before round 1</span>
                    <InfoTip text="When on, only players who checked in before round 1 started can post a score — everyone else is refused with a clear message, and an admin can add them by hand. When off, anyone in the room can play." />
                </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                    <label className={labelClass}>
                        Late-submit grace (seconds) <InfoTip text="How long after a round's end a score is still accepted. AtGames cabinets only upload a score when the player fully exits the table, so hosts running 'exit at the buzzer' rules want 120–180. A phone-submit frenzy can keep 60." />
                    </label>
                    <input
                        type="number" min={0} max={600} value={state.endGraceSec}
                        onChange={e => set('endGraceSec', Math.max(0, Math.min(600, Number(e.target.value) || 0)))}
                        className={inputClass}
                    />
                </div>
                <div>
                    <label className={labelClass}>
                        Flag scores faster than (seconds) <InfoTip text="0 = off. Scores posted sooner than this after a round opens get a 'fast' badge on the board, so you can eyeball the impossible ones. It is a HINT for you, never an automatic rejection — Arcaid sees submission time, not play time." />
                    </label>
                    <input
                        type="number" min={0} max={86400} value={state.minElapsedSec}
                        onChange={e => set('minElapsedSec', Math.max(0, Number(e.target.value) || 0))}
                        className={inputClass}
                    />
                </div>
            </div>

            <div className="mb-4">
                <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
                    <label className="block text-xs font-display uppercase tracking-wider text-muted">
                        Rounds · times in {zoneLabel(state.timezone)} <InfoTip text="A round is one time window with one or more tables. Every table in a round opens and closes together, and rounds run one after another. Scores only count inside the window, on the server's clock." />
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                        <input
                            type="checkbox" checked={state.sameTablesForAllRounds}
                            onChange={e => {
                                const on = e.target.checked;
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
                            className="accent-neon-cyan"
                        />
                        <span className="text-xs text-muted">Same tables for all rounds</span>
                    </label>
                </div>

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
                                className={`p-3 rounded border ${error ? 'border-neon-coral/60' : 'border-border'} bg-surface`}
                            >
                                <div className="grid grid-cols-1 md:grid-cols-[3rem_1fr_1fr_2.5rem] gap-2 items-end">
                                    <div className="text-xs font-display uppercase tracking-wider text-muted pb-2">
                                        R{round.roundNo}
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
                                    <div>
                                        {!locked && state.rounds.length > 1 && (
                                            <button
                                                type="button" onClick={() => removeRound(round.roundNo)}
                                                title={`Remove round ${round.roundNo}`}
                                                aria-label={`Remove round ${round.roundNo}`}
                                                className="px-2 py-2 rounded border border-border text-muted hover:text-neon-coral hover:border-neon-coral transition-colors text-sm"
                                            >×</button>
                                        )}
                                    </div>
                                </div>

                                <div className="mt-2 md:pl-[3.5rem]">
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
                                                    <button
                                                        type="button" onClick={() => removeTable(round.roundNo, i)}
                                                        title={`Remove ${gameName.trim() || 'this table'} from round ${round.roundNo}`}
                                                        aria-label={`Remove table ${i + 1} from round ${round.roundNo}`}
                                                        className="shrink-0 px-2 py-2 rounded border border-border text-muted hover:text-neon-coral hover:border-neon-coral transition-colors text-sm"
                                                    >×</button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                    {!locked && round.gameNames.length < MAX_TABLES_PER_ROUND && totalTables < MAX_EVENT_TABLES && (
                                        <button
                                            type="button" onClick={() => addTable(round.roundNo)}
                                            className="mt-2 px-3 py-1.5 rounded border border-border text-muted hover:text-neon-cyan hover:border-neon-cyan transition-colors text-xs"
                                        >+ Add table</button>
                                    )}
                                </div>

                                <div className="mt-1.5 flex items-center gap-3 flex-wrap">
                                    {lasts && (
                                        <span className="text-xs text-faint">
                                            Lasts {lasts}{several ? ' · every table in this round shares this window' : ''}
                                        </span>
                                    )}
                                    {locked && (
                                        <span className="text-xs text-neon-amber">
                                            This round has already started — its tables and window are fixed.
                                        </span>
                                    )}
                                    {error && <span className="text-xs text-neon-coral">{error}</span>}
                                </div>
                            </div>
                        );
                    })}
                </div>

                {state.rounds.length < MAX_ROUNDS && totalTables < MAX_EVENT_TABLES && (
                    <button
                        type="button" onClick={addRound}
                        className="mt-2 px-3 py-1.5 rounded border border-border text-muted hover:text-neon-cyan hover:border-neon-cyan transition-colors text-xs"
                    >+ Add round</button>
                )}
            </div>
        </>
    );
}
