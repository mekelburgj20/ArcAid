import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useDepsChanged } from '../hooks/useDepsChanged';
import NeonCard from './NeonCard';
import { CheckCircle2, Circle, ChevronRight, X } from 'lucide-react';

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
    <NeonCard glowColor="cyan" className="mb-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="font-display text-sm font-bold uppercase tracking-wider text-neon-cyan">
          Setup Progress
        </h3>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted">
            {completedCount} / {items.length} complete
          </span>
          <button
            onClick={handleDismiss}
            className="flex items-center gap-1 text-xs text-muted hover:text-neon-cyan transition-colors"
            title="Hide this checklist permanently"
          >
            <X className="w-3 h-3" />
            Hide forever
          </button>
        </div>
      </div>

      {/* Progress bar */}
      <div className="w-full bg-raised rounded-full h-2 mb-4 border border-border">
        <div
          className="h-full rounded-full bg-neon-cyan transition-all duration-500"
          style={{ width: `${(completedCount / items.length) * 100}%` }}
        />
      </div>

      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.label}>
            <Link
              to={item.link}
              className="flex items-center gap-3 px-3 py-2 rounded bg-raised border border-border hover:border-neon-cyan/30 transition-colors group"
            >
              {item.complete ? (
                <CheckCircle2 className="w-5 h-5 text-neon-green flex-shrink-0" />
              ) : (
                <Circle className="w-5 h-5 text-neon-amber flex-shrink-0" />
              )}
              <span
                className={`flex-1 text-sm ${item.complete ? 'text-muted line-through' : 'text-primary'}`}
              >
                {item.label}
              </span>
              {!item.complete && (
                <span className="flex items-center gap-1 text-xs text-neon-cyan opacity-0 group-hover:opacity-100 transition-opacity">
                  {item.linkLabel}
                  <ChevronRight className="w-3 h-3" />
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </NeonCard>
  );
}
