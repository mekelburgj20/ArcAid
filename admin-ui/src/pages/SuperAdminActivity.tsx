import ActivityTimeline from '../components/ActivityTimeline';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';

/**
 * Super-admin -> Activity (G14, v2.227.0, ADR 0037): every room's activity
 * log plus the room-less rows (plays that went to Global or matched nothing,
 * sync jobs, iScored poller and bot errors), with a room filter and the
 * count of log writes that failed since boot.
 */
export default function SuperAdminActivity() {
  return (
    <PageShell width="admin">
      <PageTitle title="Activity" sub="Every room, plus server-level and Global-only events. Last 90 days." />
      <div className="mt-6"><ActivityTimeline mode="super" /></div>
    </PageShell>
  );
}
