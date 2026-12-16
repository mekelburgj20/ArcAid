import { useEffect, useState } from 'react';

/**
 * X4 — the non-production banner (docs/infrastructure-improvement-plan.md §6).
 *
 * A copy of Arcaid that is not production (a staging server, a laptop) says
 * so on every page, so nobody files a staging bug as a production one, or
 * waves off a real production bug thinking they were on staging. The server
 * names its copy in `GET /api/version` (`env`, from `ARCAID_ENV`); this shows
 * for anything but `production`, and never on a failed or older answer (no
 * `env`), so production can never show it by accident.
 *
 * Mounted once in `App.tsx` above the routes, so it is on every layout, the
 * standalone pages and the kiosk alike. It is a fixed tab hanging from the
 * top edge that takes no clicks (`pointer-events-none`), so it never moves a
 * layout (PublicLayout is a full-height flex column) or covers a control.
 * Its own opaque `bg-deep` slab with coral ink and edge: an accent on deep
 * clears 4.5:1 in every theme (the contrast bar), whatever it sits over.
 */

function shouldShowEnvBanner(env: unknown): env is string {
  return typeof env === 'string' && env.trim() !== '' && env.trim().toLowerCase() !== 'production';
}

export default function EnvironmentBanner() {
  const [env, setEnv] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/version')
      .then(res => (res.ok ? res.json() : null))
      .then((data: { env?: unknown } | null) => {
        if (!cancelled && data && shouldShowEnvBanner(data.env)) setEnv(data.env.trim());
      })
      .catch(() => { /* offline or an older server: no banner */ });
    return () => { cancelled = true; };
  }, []);

  if (!env) return null;

  return (
    <div
      role="note"
      data-testid="environment-banner"
      className="fixed top-0 left-1/2 -translate-x-1/2 z-[10000] pointer-events-none px-3 py-0.5 rounded-b border border-t-0 border-neon-coral bg-deep text-neon-coral text-xs font-bold uppercase tracking-wider whitespace-nowrap shadow-lg shadow-black/40"
    >
      {env} copy · not the live Arcaid
    </div>
  );
}
