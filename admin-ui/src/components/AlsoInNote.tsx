/**
 * B1 (ADR 0054) - on a history row that is one play counting in several
 * tournaments: the others it also counts in. Names wrap, never ellipsize.
 */
export default function AlsoInNote({ names, className = '' }: { names?: string[] | null; className?: string }) {
    if (!names || names.length === 0) return null;
    return (
        <span className={`text-xs text-faint break-words ${className}`.trim()} data-testid="also-in-note">
            Also in: <span className="text-muted">{names.join(', ')}</span>
        </span>
    );
}
