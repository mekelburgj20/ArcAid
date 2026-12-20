import { Link } from 'react-router-dom';

/**
 * C3 - the small tag after a comment's name that says where it came from: on a
 * room game page "Shared" (also on the Global page) or "From the Global page";
 * on the Global game page the room a tip was shared from, as a link, or "From
 * a room" when the room may not be named (a private room, owner 2026-12-19).
 * The name wraps, never ellipsised.
 */
const TAG = 'inline-flex items-center rounded-full border border-neon-cyan/40 px-2 py-0.5 text-xs text-neon-cyan break-words';

export default function CommentOriginTag({ text, to, title }: { text: string; to?: string; title?: string }) {
  if (to) {
    return (
      <Link to={to} title={title} className={`${TAG} part-focus hover:underline`}>
        {text}
      </Link>
    );
  }
  return <span title={title} className={TAG}>{text}</span>;
}
