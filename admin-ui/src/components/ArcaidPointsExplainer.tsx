import { ARCAID_POINTS_LINES } from '../lib/arcaidPointsText';

/** The explainer's list (B32.2): on the Standings page and on the Help page. */
export default function ArcaidPointsExplainer({ className = '' }: { /** Layout only. */ className?: string }) {
  return (
    <ul className={`list-disc space-y-2 pl-5 text-sm leading-relaxed text-primary ${className}`.trim()}>
      {ARCAID_POINTS_LINES.map(line => (
        <li key={line.text}>
          {line.lead && <><strong>{line.lead}</strong>{' '}</>}
          {line.text}
        </li>
      ))}
    </ul>
  );
}
