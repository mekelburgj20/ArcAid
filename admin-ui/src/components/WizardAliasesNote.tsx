/**
 * C10: "also on the Wizard as ..." for a catalogue game that LU's Table Manager
 * ships under other names (its editions fold onto this one row). The names
 * wrap whole, never clipped. Renders nothing when there are none.
 */
export default function WizardAliasesNote({ names, className = '' }: { names?: string[] | null; className?: string }) {
  const list = (names ?? []).filter(n => n && n.trim());
  if (list.length === 0) return null;
  return (
    <p className={`text-xs text-muted break-words ${className}`} data-testid="wizard-aliases">
      Also on the Wizard as {list.map((n, i) => (
        <span key={n}>{i > 0 ? ', ' : ''}<span className="text-primary">{n}</span></span>
      ))}
    </p>
  );
}
