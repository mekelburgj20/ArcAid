import { useEffect, useState, useRef } from 'react';
import { api } from '../lib/api';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import Switch from '../components/parts/Switch';
import { SearchInput } from '../components/parts/Field';
import { Skeleton } from '../components/parts/Skeleton';
import { chipClass } from '../lib/chipClass';

type LogLevel = 'ALL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';

const LEVELS: Array<{ value: LogLevel; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'ERROR', label: 'Errors' },
  { value: 'WARN', label: 'Warnings' },
  { value: 'INFO', label: 'Info' },
  { value: 'DEBUG', label: 'Debug' },
];

const levelColors: Record<string, string> = {
  ERROR: 'ink-danger',
  WARN: 'text-neon-amber',
  INFO: 'text-primary',
  DEBUG: 'text-muted',
};

export default function Logs() {
  const [logs, setLogs] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<LogLevel>('ALL');
  const [autoScroll, setAutoScroll] = useState(true);
  const [search, setSearch] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);

  // State is set in the promise callbacks, after the read answers (X8.2).
  const fetchLogs = () => api.get<{ logs: string }>('/logs')
    .then(data => { setLogs(data.logs ?? ''); setFailed(false); })
    // What was read before stays on screen: a missed read never replaces the log.
    .catch(() => setFailed(true));

  useEffect(() => {
    fetchLogs();
    const interval = setInterval(fetchLogs, 5000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    // The box scrolls, never the page around it.
    const box = boxRef.current;
    if (autoScroll && box) box.scrollTop = box.scrollHeight;
  }, [logs, autoScroll, filter, search]);

  const lines = (logs ?? '').split('\n').filter(Boolean);
  const filteredLines = lines.filter(line => {
    if (filter !== 'ALL') {
      if (!line.includes(`[${filter}]`)) return false;
    }
    if (search) {
      if (!line.toLowerCase().includes(search.toLowerCase())) return false;
    }
    return true;
  });

  const downloadLogs = () => {
    const blob = new Blob([logs ?? ''], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `arcaid-logs-${new Date().toISOString().split('T')[0]}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const colorize = (line: string) => {
    for (const [level, color] of Object.entries(levelColors)) {
      if (line.includes(`[${level}]`)) return color;
    }
    return 'text-muted';
  };

  return (
    <PageShell width="admin">
      <PageTitle
        title="Server Logs"
        sub="What the server has written lately. New lines appear every 5 seconds."
        actions={<Button variant="secondary" size="sm" onClick={downloadLogs} disabled={!logs}>Download</Button>}
      />
      <Panel title="Log" className="mt-6">
        <div className="mb-3 flex flex-wrap items-end gap-x-4 gap-y-3">
          <SearchInput
            id="log-search" label="Search" placeholder="A word in the line" value={search}
            onChange={e => setSearch(e.target.value)} className="min-w-0 flex-1 basis-60 sm:max-w-sm"
          />
          <div className="flex flex-wrap gap-2 pb-1" role="group" aria-label="Show">
            {LEVELS.map(l => (
              <button key={l.value} type="button" onClick={() => setFilter(l.value)} aria-pressed={filter === l.value} className={chipClass(filter === l.value)}>
                {l.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 pb-1 text-sm text-muted sm:ml-auto">
            <span aria-hidden="true">Follow new lines</span>
            <Switch label="Follow new lines" checked={autoScroll} onChange={setAutoScroll} />
          </div>
        </div>

        {failed && (
          <p className="mt-0 mb-3 text-sm ink-danger" role="alert">
            {logs === null ? 'Could not load the log.' : 'Could not read the newest lines. These are from before.'} Trying again by itself.
          </p>
        )}

        <div
          ref={boxRef}
          role="region"
          aria-label="Log lines"
          tabIndex={0}
          className="part-focus h-[calc(100dvh-20rem)] min-h-80 overflow-y-auto rounded bg-deep p-3 font-mono text-xs leading-relaxed"
        >
          {logs === null && !failed && (
            <div role="status" aria-busy="true" className="space-y-2">
              <span className="sr-only">Loading the log</span>
              {['70%', '55%', '80%', '62%'].map(w => <Skeleton key={w} width={w} height={12} className="block" />)}
            </div>
          )}
          {filteredLines.map((line, i) => (
            <div key={i} className={`${colorize(line)} whitespace-pre-wrap wrap-anywhere`}>{line}</div>
          ))}
          {logs !== null && filteredLines.length === 0 && (
            <span className="text-muted">{lines.length === 0 ? 'The log is empty.' : 'No line matches. Change the search or show all.'}</span>
          )}
        </div>
      </Panel>
    </PageShell>
  );
}
