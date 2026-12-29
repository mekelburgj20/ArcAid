import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useDepsChanged } from '../hooks/useDepsChanged';
import Panel from './parts/Panel';
import Button from './parts/Button';
import { CheckCircle2, Circle } from 'lucide-react';

interface SetupChecklistProps {
  roomId: string;
  roomSlug: string;
}

interface ChecklistItem {
  label: string;
  complete: boolean;
  link: string;
  linkLabel: string;
}

const DISMISSED_KEY = (roomId: string) => `arcaid-setup-dismissed-${roomId}`;

const isFlagOn = (settings: Record<string, string>, key: string): boolean => {
  // Default-on: missing/undefined treated as enabled. Matches the
  // server-side `isDiscordEnabledForRoom` semantics (`raw !== 'false'`).
  const v = settings[key];
  return v !== 'false';
};

export default function SetupChecklist({ roomId, roomSlug }: SetupChecklistProps) {
  const [items, setItems] = useState<ChecklistItem[]>([]);
  // A room hidden on this device is known from the first render: read at
  // mount, and again in the render that changes room (X8.2).
  const isStoredDismissed = () => localStorage.getItem(DISMISSED_KEY(roomId)) === 'true';
  const [loading, setLoading] = useState(() => !isStoredDismissed());
  const [dismissed, setDismissed] = useState(isStoredDismissed);
  const roomChanged = useDepsChanged([roomId, roomSlug]);
  if (roomChanged && isStoredDismissed()) {
    setDismissed(true);
    setLoading(false);
  }

  useEffect(() => {
    if (localStorage.getItem(DISMISSED_KEY(roomId)) === 'true') return;

    const fetchData = async () => {
      try {
        const [settings, tournaments] = await Promise.all([
          api.get<Record<string, string>>(`/rooms/${roomId}/settings`),
          api.get<unknown[]>(`/rooms/${roomId}/tournaments`),
        ]);

        const checklist: ChecklistItem[] = [
          {
            label: 'Tournament configured',
            complete: tournaments.length > 0,
            link: `/${roomSlug}/admin/tournaments`,
            linkLabel: 'Create tournament',
          },
        ];

        if (isFlagOn(settings, 'DISCORD_ENABLED')) {
          checklist.push({
            label: 'Discord configured',
            complete:
              !!(settings['DISCORD_GUILD_ID']?.trim()) &&
              !!(settings['DISCORD_ANNOUNCEMENT_CHANNEL_ID']?.trim()),
            link: `/${roomSlug}/admin/settings`,
            linkLabel: 'Configure',
          });
        }

        if (isFlagOn(settings, 'ISCORED_ENABLED')) {
          checklist.push({
            label: 'iScored configured',
            complete:
              !!(settings['ISCORED_USERNAME']?.trim()) &&
              !!(settings['ISCORED_PUBLIC_URL']?.trim()),
            link: `/${roomSlug}/admin/settings`,
            linkLabel: 'Configure',
          });
        }

        const allComplete = checklist.every((i) => i.complete);
        if (allComplete) {
          // Once everything is green, persist and never show again.
          localStorage.setItem(DISMISSED_KEY(roomId), 'true');
          setDismissed(true);
        } else {
          setItems(checklist);
        }
      } catch {
        // If fetching fails, don't show the checklist
        setDismissed(true);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [roomId, roomSlug]);

  if (dismissed || loading) return null;

  const completedCount = items.filter((i) => i.complete).length;

  const handleDismiss = () => {
    localStorage.setItem(DISMISSED_KEY(roomId), 'true');
    setDismissed(true);
  };

  return (
    <Panel title="Setup progress">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">{completedCount} of {items.length} done</p>
        <Button variant="secondary" size="xs" onClick={handleDismiss} title="Hide this checklist permanently">Hide forever</Button>
      </div>
      <div className="mb-4 h-2 w-full rounded-full bg-raised" aria-hidden="true">
        <div className="h-full rounded-full bg-neon-cyan" style={{ width: `${(completedCount / items.length) * 100}%` }} />
      </div>
      <ul className="m-0 list-none space-y-2 p-0">
        {items.map((item) => (
          <li key={item.label}>
            <Link to={item.link} className="part-focus flex min-h-11 items-center gap-3 rounded bg-raised/60 px-3 py-2 text-sm hover:bg-raised">
              {item.complete ? (
                <CheckCircle2 aria-label="Done" className="h-5 w-5 flex-shrink-0 text-neon-green" />
              ) : (
                <Circle aria-label="To do" className="h-5 w-5 flex-shrink-0 text-neon-amber" />
              )}
              <span className={`min-w-0 flex-1 ${item.complete ? 'text-muted' : 'text-primary'}`}>{item.label}</span>
              {!item.complete && <span className="text-[13px] text-neon-cyan underline">{item.linkLabel}</span>}
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
