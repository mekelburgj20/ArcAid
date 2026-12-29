import { useState, useEffect, useId } from 'react';
import { Select } from './parts/Field';
import { DEFAULT_TIMEZONE, TIMEZONES, zoneLabel } from '../lib/timezone';

type Frequency = 'daily' | 'weekly' | 'monthly';

const DAYS_OF_WEEK = [
  { label: 'Sun', value: 0 },
  { label: 'Mon', value: 1 },
  { label: 'Tue', value: 2 },
  { label: 'Wed', value: 3 },
  { label: 'Thu', value: 4 },
  { label: 'Fri', value: 5 },
  { label: 'Sat', value: 6 },
];

interface ScheduleBuilderProps {
  value: { cron: string; timezone: string };
  onChange: (val: { cron: string; timezone: string }) => void;
}

/** Attempts to parse a cron expression back into UI-friendly state. */
function parseCron(cron: string): { frequency: Frequency; hour: number; minute: number; dayOfWeek: number; dayOfMonth: number | 'L' } {
  const parts = cron.split(' ');
  const minute = parseInt(parts[0]) || 0;
  const hour = parseInt(parts[1]) || 0;
  const dom = parts[2];
  const dow = parts[4];

  if (dom === 'L') {
    return { frequency: 'monthly', hour, minute, dayOfWeek: 0, dayOfMonth: 'L' };
  }
  if (dom !== '*' && parseInt(dom) >= 1) {
    return { frequency: 'monthly', hour, minute, dayOfWeek: 0, dayOfMonth: parseInt(dom) };
  }
  if (dow !== '*') {
    return { frequency: 'weekly', hour, minute, dayOfWeek: parseInt(dow), dayOfMonth: 1 };
  }
  return { frequency: 'daily', hour, minute, dayOfWeek: 0, dayOfMonth: 1 };
}

function buildCron(frequency: Frequency, hour: number, minute: number, dayOfWeek: number, dayOfMonth: number | 'L'): string {
  switch (frequency) {
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${dayOfWeek}`;
    case 'monthly':
      return `${minute} ${hour} ${dayOfMonth} * *`;
  }
}

function formatSchedulePreview(frequency: Frequency, hour: number, minute: number, dayOfWeek: number, dayOfMonth: number | 'L', timezone: string): string {
  const time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
  const city = timezone.split('/').pop()?.replace(/_/g, ' ') || timezone;
  const label = zoneLabel(timezone);
  const tz = label && label !== timezone ? `${city} (${label})` : city;

  switch (frequency) {
    case 'daily':
      return `Every day at ${time} ${tz}`;
    case 'weekly': {
      const dayName = DAYS_OF_WEEK.find(d => d.value === dayOfWeek)?.label || '??';
      return `Every ${dayName} at ${time} ${tz}`;
    }
    case 'monthly':
      return dayOfMonth === 'L'
        ? `Last day of every month at ${time} ${tz}`
        : `${ordinal(dayOfMonth)} of every month at ${time} ${tz}`;
  }
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export default function ScheduleBuilder({ value, onChange }: ScheduleBuilderProps) {
  const parsed = parseCron(value.cron);
  const [frequency, setFrequency] = useState<Frequency>(parsed.frequency);
  const [hour, setHour] = useState(parsed.hour);
  const [minute, setMinute] = useState(parsed.minute);
  const [dayOfWeek, setDayOfWeek] = useState(parsed.dayOfWeek);
  const [dayOfMonth, setDayOfMonth] = useState<number | 'L'>(parsed.dayOfMonth);
  const [timezone, setTimezone] = useState(value.timezone || DEFAULT_TIMEZONE);

  // The parent may change the zone after mount — the create form is seeded
  // with the ROOM's zone once the settings read lands, after this builder has
  // already mounted with the default. Follow it, or the select shows one zone
  // while the form saves another. (Adjusted during render, React's pattern for
  // state derived from a changed prop.)
  const [seenValueTz, setSeenValueTz] = useState(value.timezone);
  if (value.timezone !== seenValueTz) {
    setSeenValueTz(value.timezone);
    if (value.timezone && value.timezone !== timezone) setTimezone(value.timezone);
  }

  useEffect(() => {
    const cron = buildCron(frequency, hour, minute, dayOfWeek, dayOfMonth);
    onChange({ cron, timezone });
  }, [frequency, hour, minute, dayOfWeek, dayOfMonth, timezone]);

  const id = useId();

  return (
    <div className="space-y-4">
      {/* Frequency row */}
      <div className="flex flex-wrap items-start gap-x-6 gap-y-5">
        <Select id={`${id}-repeats`} label="Repeats" value={frequency} onChange={e => setFrequency(e.target.value as Frequency)}>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
          <option value="monthly">Monthly</option>
        </Select>

        {/* Day of week (weekly only): seven columns, so a phone fits them all. */}
        {frequency === 'weekly' && (
          <div className="part-field w-full sm:w-auto">
            <span className="part-field__label">Day</span>
            <div className="grid grid-cols-7 gap-1" role="group" aria-label="Day">
              {DAYS_OF_WEEK.map(d => (
                <button
                  key={d.value}
                  type="button"
                  onClick={() => setDayOfWeek(d.value)}
                  aria-pressed={dayOfWeek === d.value}
                  className={`part-focus min-h-11 min-w-0 cursor-pointer rounded border text-[13px] font-medium transition-colors sm:w-11 ${
                    dayOfWeek === d.value
                      ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                      : 'bg-raised border-border text-muted hover:border-neon-cyan/50'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Day of month (monthly only) */}
        {frequency === 'monthly' && (
          <Select id={`${id}-dom`} label="Day of Month" value={dayOfMonth} onChange={e => { const v = e.target.value; setDayOfMonth(v === 'L' ? 'L' : parseInt(v)); }}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map(d => (
              <option key={d} value={d}>{ordinal(d)}</option>
            ))}
            <option value="L">Last day</option>
          </Select>
        )}

        <Select id={`${id}-hour`} label="Hour" className="w-24" value={hour} onChange={e => setHour(parseInt(e.target.value))}>
          {Array.from({ length: 24 }, (_, i) => i).map(h => (
            <option key={h} value={h}>{h.toString().padStart(2, '0')}</option>
          ))}
        </Select>
        <Select id={`${id}-minute`} label="Minute" className="w-24" value={minute} onChange={e => setMinute(parseInt(e.target.value))}>
          {[0, 1, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => (
            <option key={m} value={m}>{m.toString().padStart(2, '0')}</option>
          ))}
        </Select>

        <Select id={`${id}-timezone`} label="Timezone" className="min-w-0 max-w-full" value={timezone} onChange={e => setTimezone(e.target.value)}>
            {/* A stored zone outside the list must still display as itself. */}
            {!TIMEZONES.includes(timezone) && <option value={timezone}>{timezone.replace(/_/g, ' ')}</option>}
            {TIMEZONES.map(tz => (
              <option key={tz} value={tz}>{tz.replace(/_/g, ' ')}</option>
            ))}
        </Select>
      </div>

      {/* Preview */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="text-neon-green">
          {formatSchedulePreview(frequency, hour, minute, dayOfWeek, dayOfMonth, timezone)}
        </span>
        <code className="text-muted text-xs font-mono">{buildCron(frequency, hour, minute, dayOfWeek, dayOfMonth)}</code>
      </div>
    </div>
  );
}
