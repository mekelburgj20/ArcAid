import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Flag, Pencil, Trash2 } from 'lucide-react';
import { parseServerDate } from '../lib/format';
import ConfirmModal from './ConfirmModal';
import Button from './parts/Button';
import { TextArea } from './parts/Field';
import { useToast } from './Toast';

/**
 * D6 - one comment or tip on a game page, room or Global: the words, and what
 * the viewer may do with them. Its author edits it in place or deletes it; an
 * admin (`canModerate`) deletes but never edits someone else's words; anyone
 * else signed in gets `onFlag` where the page offers reports. The server
 * decides all of it again.
 */

/** `GameCommentSchema`'s cap on the text. */
export const COMMENT_MAX_LENGTH = 500;

export interface CommentCardComment {
  id: number;
  display_name: string;
  type: 'comment' | 'tip';
  body: string;
  created_at: string;
  edited_at?: string | null;
}

interface CommentCardProps {
  comment: CommentCardComment;
  /** The comment's own address: PATCH edits it, DELETE deletes it. */
  url: string;
  token: string | null;
  own: boolean;
  canModerate?: boolean;
  onFlag?: () => void;
  /** Reload the list: an edit was saved, or the comment is gone. */
  onChanged: () => void;
  postedOn: string;
  /** Before the name (an avatar). */
  avatar?: ReactNode;
  /** Before everything (the tip's bulb). */
  icon?: ReactNode;
  /** The name and date under the words instead of over them. */
  metaBelow?: boolean;
  /** After the name: where the comment came from (C3, `CommentOriginTag`). */
  tag?: ReactNode;
  className?: string;
}

const ICON_BUTTON = 'part-focus inline-flex items-center justify-center w-9 h-9 pointer-coarse:w-11 pointer-coarse:h-11 rounded text-faint transition-colors';

function editedText(editedAt: string): string | null {
  const when = parseServerDate(editedAt);
  if (!when) return null;
  return `edited ${when.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}

/** PATCH or DELETE one comment. Null when it worked, else what to tell the player. */
async function send(url: string, token: string | null, method: 'PATCH' | 'DELETE', body?: string): Promise<string | null> {
  const failed = method === 'PATCH' ? 'Could not save your edit. Please try again.' : 'Could not delete it. Please try again.';
  try {
    const res = await fetch(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify({ body }) }),
    });
    if (res.ok) return null;
    const answer = await res.json().catch(() => ({})) as { error?: string };
    return answer.error || failed;
  } catch {
    return failed;
  }
}

export default function CommentCard({
  comment, url, token, own, canModerate = false, onFlag, onChanged,
  postedOn, avatar, icon, metaBelow = false, tag, className = '',
}: CommentCardProps) {
  const { toast } = useToast();
  const noun = comment.type === 'tip' ? 'tip' : 'comment';
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const fieldId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const editing = draft !== null;

  // Opening the editor puts the cursor at the end of the words; closing it
  // gives the keyboard back to the Edit button.
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) {
      const field = fieldRef.current;
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
    } else if (wasEditing.current) {
      editRef.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);

  const close = () => { setDraft(null); setError(null); };

  const text = (draft ?? '').trim();
  const save = async () => {
    if (!text || saving) return;
    if (text === comment.body) { close(); return; }
    setSaving(true);
    const problem = await send(url, token, 'PATCH', text);
    setSaving(false);
    if (problem) { setError(problem); return; }
    close();
    onChanged();
  };

  const remove = async () => {
    setConfirming(false);
    const problem = await send(url, token, 'DELETE');
    if (problem) { toast(problem, 'error'); return; }
    onChanged();
  };

  const edited = comment.edited_at ? editedText(comment.edited_at) : null;
  const meta = (
    <div className={`flex items-center gap-x-2 gap-y-0.5 flex-wrap text-xs text-faint ${metaBelow ? 'mt-1' : 'mb-1'}`}>
      {avatar}
      <span className={`break-words ${metaBelow ? '' : 'text-sm font-medium text-primary'}`}>{comment.display_name}</span>
      {tag}
      <span>{postedOn}</span>
      {edited && <span>{edited}</span>}
    </div>
  );

  return (
    <div className={`bg-surface border rounded-lg px-4 py-3 flex items-start gap-3 ${className}`}>
      {icon}
      <div className="flex-1 min-w-0">
        {!metaBelow && meta}
        {editing ? (
          <form
            className={metaBelow ? '' : 'mt-2'}
            onSubmit={e => { e.preventDefault(); void save(); }}
            onKeyDown={e => { if (e.key === 'Escape' && !saving) { e.stopPropagation(); close(); } }}
          >
            <TextArea
              ref={fieldRef}
              id={fieldId}
              label={`Edit your ${noun}`}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              maxLength={COMMENT_MAX_LENGTH}
              rows={5}
              hint={`${draft.length}/${COMMENT_MAX_LENGTH}`}
              error={error}
            />
            <div className="flex justify-end gap-2 mt-2">
              <Button variant="secondary" className="pointer-coarse:min-h-11" onClick={close} disabled={saving}>Cancel</Button>
              <Button type="submit" className="pointer-coarse:min-h-11" disabled={saving || !text}>{saving ? 'Saving...' : 'Save'}</Button>
            </div>
          </form>
        ) : (
          <p className={`text-sm whitespace-pre-wrap break-words ${metaBelow ? 'text-primary' : 'text-muted'}`}>{comment.body}</p>
        )}
        {metaBelow && meta}
      </div>
      {!editing && (
        <div className="flex items-center flex-shrink-0 -my-1.5 -mr-2">
          {own && (
            <button ref={editRef} type="button" onClick={() => setDraft(comment.body)} aria-label={`Edit your ${noun}`} title={`Edit your ${noun}`} className={`${ICON_BUTTON} hover:text-neon-cyan`}>
              <Pencil size={14} aria-hidden="true" />
            </button>
          )}
          {(own || canModerate) && (
            <button type="button" onClick={() => setConfirming(true)} aria-label={`Delete ${own ? 'your' : 'this'} ${noun}`} title={`Delete ${own ? 'your' : 'this'} ${noun}`} className={`${ICON_BUTTON} hover:text-neon-coral`}>
              <Trash2 size={14} aria-hidden="true" />
            </button>
          )}
          {!own && !canModerate && onFlag && (
            <button type="button" onClick={onFlag} aria-label={`Report this ${noun}`} title={`Report this ${noun}`} className={`${ICON_BUTTON} hover:text-neon-magenta`}>
              <Flag size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {confirming && (
        <ConfirmModal
          title={own ? `Delete your ${noun}?` : `Delete this ${noun}?`}
          message={own
            ? `Nobody will see it any more. You cannot undo this.`
            : `This removes ${comment.display_name}'s ${noun} for good. You cannot undo this.`}
          confirmLabel="Delete"
          onConfirm={() => void remove()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}
