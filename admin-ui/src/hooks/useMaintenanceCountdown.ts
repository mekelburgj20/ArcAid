import { useEffect, useState } from 'react';
import { formatCountdown } from '../lib/scoreboardHelpers';

/**
 * A card's "time left" until its next maintenance, re-read every minute.
 * Shared by every score card style (X8: was five copies of one effect).
 *
 * A new target is read at once, during the render that brings it; the effect
 * only runs the minute tick.
 */
export function useMaintenanceCountdown(target: string | null | undefined): string | null {
  const read = () => (target ? formatCountdown(target) : null);
  const [countdown, setCountdown] = useState<string | null>(read);
  const [countdownFor, setCountdownFor] = useState(target);
  if (countdownFor !== target) {
    setCountdownFor(target);
    setCountdown(read());
  }

  useEffect(() => {
    if (!target) return;
    const interval = setInterval(() => {
      setCountdown(formatCountdown(target));
    }, 60000);
    return () => clearInterval(interval);
  }, [target]);

  return countdown;
}
