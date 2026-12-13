import { useState } from 'react';
import { resolveAvatarUrl } from '../lib/avatar';

/** A player in a `ListRow`'s tile: the avatar, or the name's first letter when there is none or it does not load. */
export default function PlayerTile({ player }: {
  player: { user_id: string; name: string; avatar_hash: string | null; avatar_url: string | null };
}) {
  const [broken, setBroken] = useState(false);
  const url = resolveAvatarUrl(player.user_id, player.avatar_url ?? player.avatar_hash);
  if (url && !broken) return <img src={url} alt="" loading="lazy" onError={() => setBroken(true)} />;
  return <>{player.name.charAt(0).toUpperCase()}</>;
}
