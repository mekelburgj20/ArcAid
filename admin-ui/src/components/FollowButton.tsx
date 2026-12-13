import { UserCheck, UserPlus } from 'lucide-react';
import Button from './parts/Button';
import type { ButtonSize } from './parts/buttonClasses';
import { useToast } from './Toast';
import { useFollowing } from '../hooks/useFollowing';
import { isFollowable } from '../lib/followable';

/**
 * Follow / Following for one player (B32.1): the Global board rows, the player
 * quick view and the player page. Draws nothing for yourself, for a name with no
 * account behind it, to a signed-out viewer, or until the follow list has
 * answered (a button that says Follow and then corrects itself is a wrong
 * button). It never presses the row it sits in.
 *
 * `quiet` is for a button repeated down a list: an outline, so twenty of them do
 * not outshout the scores.
 */
export default function FollowButton({ userId, name, playerKey, size = 'xs', quiet = false, className = '' }: {
  userId: string | null | undefined;
  name: string;
  /** The board row's `player_key`, when there is one. */
  playerKey?: string | null;
  size?: ButtonSize;
  quiet?: boolean;
  /** Layout only. */
  className?: string;
}) {
  const { viewerId, ready, ids, pending, toggle } = useFollowing();
  const { toast } = useToast();
  if (!viewerId || !ready || !isFollowable(userId, playerKey) || userId === viewerId) return null;

  const following = ids.has(userId);
  const press = async () => {
    if (await toggle(userId)) return;
    toast(following ? `Couldn't unfollow ${name}. Try again.` : `Couldn't follow ${name}. Try again.`, 'error');
  };
  return (
    <Button
      variant={following || quiet ? 'secondary' : 'primary'}
      size={size}
      aria-pressed={following}
      aria-label={following ? `Following ${name}` : `Follow ${name}`}
      aria-busy={pending.has(userId) || undefined}
      title={following ? `Stop following ${name}` : `See ${name}'s scores on your Friends boards`}
      onClick={e => { e.stopPropagation(); void press(); }}
      // A finger gets the room around a small button in a list.
      className={`${quiet ? "relative max-sm:after:absolute max-sm:after:-inset-[9px] max-sm:after:content-['']" : ''} ${className}`}
    >
      {following
        ? <UserCheck size={14} aria-hidden="true" className="text-neon-cyan" />
        : <UserPlus size={14} aria-hidden="true" />}
      {following ? 'Following' : 'Follow'}
    </Button>
  );
}
