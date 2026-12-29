import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import type { JumpItem } from '../components/parts/JumpList';
import { SkeletonRows } from '../components/parts/Skeleton';
import { FormSwitch } from '../components/tournamentFormParts';
import { ConfirmDialog, Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import { useToast } from '../components/Toast';
import IScoredSnapshotRestoreModal, { type SnapshotInfo } from '../components/IScoredSnapshotRestoreModal';

interface BackupInfo {
  name: string;
  size: number;
  createdAt: string;
}

interface BackupConfig {
  enabled: boolean;
  cron: string;
  retentionCount: number | null;
  retentionDays: number | null;
}

const JUMP: JumpItem[] = [
  { id: 'database', title: 'Database backups', tone: 'cyan' },
  { id: 'schedule', title: 'Schedule', tone: 'violet' },
  { id: 'snapshots', title: 'iScored snapshots', tone: 'pink' },
];

const rowClass = 'flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 xl:flex-row xl:items-center xl:justify-between';

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

/** Snapshots are identified by gameroom + filename — neither alone is unique. */
function snapKey(snap: { gameroom: string; name: string }): string {
  return `${snap.gameroom}/${snap.name}`;
}

export default function Backups() {
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const restoreNameRef = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState<{ backups?: boolean; config?: boolean; snapshots?: boolean }>({});
  const [verifying, setVerifying] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const { toast } = useToast();

  // iScored room snapshots (v2.117.0) — rollback safety for the destructive
  // iScored paths. Separate from DB backups: a snapshot is one iScored
  // gameroom's games + scores, not the Arcaid database.
  const [snapshots, setSnapshots] = useState<SnapshotInfo[]>([]);
  const [snapshotsLoading, setSnapshotsLoading] = useState(true);
  const [snapshotting, setSnapshotting] = useState(false);
  const [restoreSnapshot, setRestoreSnapshot] = useState<SnapshotInfo | null>(null);
  const [confirmSnapshotDelete, setConfirmSnapshotDelete] = useState<SnapshotInfo | null>(null);
  const [deletingSnapshot, setDeletingSnapshot] = useState<string | null>(null);

  // Schedule / retention config (mirrors GlobalSettings' form pattern).
  const [config, setConfig] = useState<Record<string, string>>({});
  const [configLoading, setConfigLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);

  // The reads set state in their promise callbacks (X8.2). A reload after an
  // action keeps the list on screen until the answer arrives.
  const readBackups = () => {
    api.get<BackupInfo[]>('/admin/backups')
      .then(list => { setBackups(list); setFailed(f => ({ ...f, backups: false })); })
      .catch(() => setFailed(f => ({ ...f, backups: true })))
      .finally(() => setLoading(false));
  };

  const readConfig = () => {
    api.get<BackupConfig>('/admin/backups/config')
      .then(cfg => {
        setConfig({
          enabled: cfg.enabled ? 'true' : 'false',
          cron: cfg.cron ?? '',
          retentionCount: cfg.retentionCount != null ? String(cfg.retentionCount) : '',
          retentionDays: cfg.retentionDays != null ? String(cfg.retentionDays) : '',
        });
      })
      // No form on a failed read: saving its empty fields would switch the backups off.
      .catch(() => setFailed(f => ({ ...f, config: true })))
      .finally(() => setConfigLoading(false));
  };

  const readSnapshots = () => {
    api.get<SnapshotInfo[]>('/admin/iscored-snapshots')
      .then(list => { setSnapshots(list); setFailed(f => ({ ...f, snapshots: false })); })
      .catch(() => setFailed(f => ({ ...f, snapshots: true })))
      .finally(() => setSnapshotsLoading(false));
  };

  useEffect(() => {
    readBackups();
    readConfig();
    readSnapshots();
  }, []);

  const handleSnapshotNow = async () => {
    setSnapshotting(true);
    try {
      const res = await api.post<{ results: { gameroom: string; ok: boolean; error?: string }[] }>(
        '/admin/iscored-snapshots', {},
      );
      const ok = res.results.filter(r => r.ok).length;
      const failed = res.results.filter(r => !r.ok);
      if (res.results.length === 0) {
        toast('No rooms have iScored enabled — nothing to snapshot', 'error');
      } else if (failed.length > 0) {
        toast(`Snapshotted ${ok}/${res.results.length} account(s). Failed: ${failed.map(f => f.gameroom).join(', ')}`, 'error');
      } else {
        toast(`Snapshotted ${ok} iScored account(s)`, 'success');
      }
      readSnapshots();
    } catch (err) {
      toast((err as Error).message || 'Snapshot failed', 'error');
    } finally {
      setSnapshotting(false);
    }
  };

  const handleSnapshotDownload = async (snap: SnapshotInfo) => {
    try {
      await api.download(
        `/admin/iscored-snapshots/${encodeURIComponent(snap.gameroom)}/${encodeURIComponent(snap.name)}/download`,
        `${snap.gameroom}-${snap.name}`,
      );
    } catch (err) {
      toast((err as Error).message || 'Download failed', 'error');
    }
  };

  const handleSnapshotDelete = async (snap: SnapshotInfo) => {
    setConfirmSnapshotDelete(null);
    setDeletingSnapshot(snapKey(snap));
    try {
      await api.delete(`/admin/iscored-snapshots/${encodeURIComponent(snap.gameroom)}/${encodeURIComponent(snap.name)}`);
      toast('Snapshot deleted', 'success');
      readSnapshots();
    } catch (err) {
      toast((err as Error).message || 'Delete failed', 'error');
    } finally {
      setDeletingSnapshot(null);
    }
  };

  const handleChange = (key: string, value: string) => {
    setConfig(prev => ({ ...prev, [key]: value }));
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const body: {
        enabled?: boolean;
        cron?: string;
        retentionCount?: number | null;
        retentionDays?: number | null;
      } = {
        enabled: config.enabled === 'true',
        cron: (config.cron ?? '').trim(),
        retentionCount: config.retentionCount?.trim() ? Number(config.retentionCount) : null,
        retentionDays: config.retentionDays?.trim() ? Number(config.retentionDays) : null,
      };
      await api.put('/admin/backups/config', body);
      toast('Backup schedule saved', 'success');
    } catch (err) {
      toast((err as Error).message || 'Failed to save backup schedule', 'error');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCreate = async () => {
    setCreating(true);
    try {
      await api.post<{ success: boolean }>('/admin/backups', {});
      toast('Backup created', 'success');
      readBackups();
    } catch (err) {
      toast((err as Error).message || 'Backup failed', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleVerify = async (name: string) => {
    setVerifying(name);
    try {
      const res = await api.get<{ ok: boolean; result: string }>(
        `/admin/backups/${encodeURIComponent(name)}/verify`,
      );
      toast(
        res.ok ? `Integrity OK: ${res.result}` : `Integrity failed: ${res.result}`,
        res.ok ? 'success' : 'error',
      );
    } catch (err) {
      toast((err as Error).message || 'Verify failed', 'error');
    } finally {
      setVerifying(null);
    }
  };

  const handleDownload = async (name: string) => {
    try {
      await api.download(`/admin/backups/${encodeURIComponent(name)}/download`, name);
    } catch (err) {
      toast((err as Error).message || 'Download failed', 'error');
    }
  };

  const openRestore = (name: string) => {
    setRestoreConfirmText('');
    setConfirmRestore(name);
  };

  const closeRestore = () => {
    setConfirmRestore(null);
    setRestoreConfirmText('');
  };

  const handleRestore = async (name: string) => {
    setConfirmRestore(null);
    setRestoreConfirmText('');
    setRestoring(name);
    try {
      await api.post<{ success: boolean; message: string }>(`/admin/backups/${encodeURIComponent(name)}/restore`, {});
      toast('Backup restored. The server will restart shortly.', 'success');
    } catch (err) {
      toast((err as Error).message || 'Restore failed', 'error');
    } finally {
      setRestoring(null);
    }
  };

  const handleDelete = async (name: string) => {
    setConfirmDelete(null);
    setDeleting(name);
    try {
      await api.delete(`/admin/backups/${encodeURIComponent(name)}`);
      toast(`Backup "${name}" deleted`, 'success');
      readBackups();
    } catch (err) {
      toast((err as Error).message || 'Delete failed', 'error');
    } finally {
      setDeleting(null);
    }
  };

  return (
    <PageShell width="admin">
      <PageTitle
        title="Backups"
        sub="Copies of the database, and of each iScored board."
        actions={<Button size="sm" onClick={handleCreate} disabled={creating || loading}>{creating ? 'Creating...' : 'Create backup'}</Button>}
      />
      <PageShell width="admin" jump={JUMP} className="mt-6">
        <PanelGroup id="database" tone="cyan" title="Database backups" sub="Restoring one replaces the live database and restarts the server. Create a new backup first.">
          <Panel wide title="Saved backups">
            {loading ? (
              <SkeletonRows count={4} label="Loading backups" />
            ) : failed.backups ? (
              <p className="text-sm ink-danger" role="alert">Could not load the backups. Reload the page to try again.</p>
            ) : backups.length === 0 ? (
              <p className="text-sm text-muted">No backups yet. Press Create backup to make one.</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0" aria-label="Backups">
                {backups.map(b => (
                  <li key={b.name} className={rowClass}>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-primary wrap-anywhere">{b.name}</p>
                      <p className="mt-0.5 text-[13px] text-muted">{new Date(b.createdAt).toLocaleString()} · {formatBytes(b.size)}</p>
                    </div>
                    <div role="group" aria-label={`Actions for ${b.name}`} className="flex flex-wrap gap-2 xl:shrink-0">
                      <Button variant="secondary" size="xs" onClick={() => handleVerify(b.name)} disabled={verifying !== null}>
                        {verifying === b.name ? 'Checking...' : 'Check'}
                      </Button>
                      <Button variant="secondary" size="xs" onClick={() => handleDownload(b.name)}>Download</Button>
                      <Button variant="danger" size="xs" onClick={() => openRestore(b.name)} disabled={restoring !== null}>
                        {restoring === b.name ? 'Restoring...' : 'Restore'}
                      </Button>
                      <Button variant="danger" size="xs" onClick={() => setConfirmDelete(b.name)} disabled={deleting !== null}>
                        {deleting === b.name ? 'Deleting...' : 'Delete'}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="schedule" tone="violet" title="Schedule" sub="When backups are made by themselves, and how many are kept.">
          <Panel wide title="Automatic backups">
            {configLoading ? (
              <SkeletonRows count={2} label="Loading the schedule" />
            ) : failed.config ? (
              <p className="text-sm ink-danger" role="alert">Could not load the schedule. Reload the page to try again.</p>
            ) : (
              <form className="space-y-5" onSubmit={e => { e.preventDefault(); void handleSaveConfig(); }}>
                <FormSwitch
                  label="Automatic backups" help="Makes a backup on the schedule below."
                  checked={config.enabled === 'true'} onChange={on => handleChange('enabled', on ? 'true' : 'false')}
                />
                <div className="grid gap-x-6 gap-y-5 lg:grid-cols-3">
                  <TextInput
                    id="backup-cron" label="Schedule (cron)" value={config.cron ?? ''} placeholder="0 3 * * *"
                    hint="Five parts. 0 3 * * * is every day at 03:00." onChange={e => handleChange('cron', e.target.value)}
                  />
                  <TextInput
                    id="backup-count" label="Backups to keep" type="number" min={0} value={config.retentionCount ?? ''} placeholder="No limit"
                    hint="The oldest go first." onChange={e => handleChange('retentionCount', e.target.value)}
                  />
                  <TextInput
                    id="backup-days" label="Days to keep" type="number" min={0} value={config.retentionDays ?? ''} placeholder="No limit"
                    hint="Older backups are deleted." onChange={e => handleChange('retentionDays', e.target.value)}
                  />
                </div>
                <Button type="submit" size="sm" disabled={savingConfig}>{savingConfig ? 'Saving...' : 'Save schedule'}</Button>
              </form>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="snapshots" tone="pink" title="iScored snapshots" sub="Each iScored board's games and scores, copied every night and before Arcaid deletes anything there.">
          <Panel wide title="Snapshots">
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button variant="secondary" size="xs" onClick={handleSnapshotNow} disabled={snapshotting}>
                {snapshotting ? 'Copying...' : 'Snapshot now'}
              </Button>
              <span className="text-[13px] text-muted">Restoring brings back a deleted game with each player's best score.</span>
            </div>
            {snapshotsLoading ? (
              <SkeletonRows count={4} label="Loading snapshots" />
            ) : failed.snapshots ? (
              <p className="text-sm ink-danger" role="alert">Could not load the snapshots. Reload the page to try again.</p>
            ) : snapshots.length === 0 ? (
              <p className="text-sm text-muted">No snapshots yet.</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0" aria-label="iScored snapshots">
                {snapshots.map(snap => (
                  <li key={snapKey(snap)} className={rowClass}>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-primary wrap-anywhere">{snap.gameroom}</p>
                      <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                        {new Date(snap.capturedAt).toLocaleString()} · {snap.reason} · {snap.games} games · {snap.scores} scores
                      </p>
                      {(!snap.gamesCaptured || !snap.scoresCaptured) && (
                        <p className="mt-0.5 text-[13px] text-neon-amber">
                          Incomplete: the {!snap.gamesCaptured ? 'game list' : 'scores'} could not be read.
                        </p>
                      )}
                    </div>
                    <div role="group" aria-label={`Actions for ${snap.gameroom}, ${new Date(snap.capturedAt).toLocaleString()}`} className="flex flex-wrap gap-2 xl:shrink-0">
                      <Button variant="secondary" size="xs" onClick={() => handleSnapshotDownload(snap)}>Download</Button>
                      <Button variant="secondary" size="xs" onClick={() => setRestoreSnapshot(snap)} disabled={restoreSnapshot !== null}>Restore</Button>
                      <Button variant="danger" size="xs" onClick={() => setConfirmSnapshotDelete(snap)} disabled={deletingSnapshot !== null}>
                        {deletingSnapshot === snapKey(snap) ? 'Deleting...' : 'Delete'}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>
      </PageShell>

      {restoreSnapshot && (
        <IScoredSnapshotRestoreModal
          snapshot={restoreSnapshot}
          onClose={() => setRestoreSnapshot(null)}
          onFinished={(message, kind) => toast(message, kind)}
        />
      )}

      {confirmSnapshotDelete && (
        <ConfirmDialog
          open
          title="Delete Snapshot"
          message={(
            <>
              Permanently delete the{' '}
              <span className="font-mono break-all text-primary">{confirmSnapshotDelete.gameroom}</span> snapshot from{' '}
              {new Date(confirmSnapshotDelete.capturedAt).toLocaleString()}? This cannot be undone.
              {snapshots.filter(s => s.gameroom === confirmSnapshotDelete.gameroom).length === 1 && (
                <span className="block mt-2 text-neon-amber">
                  This is the only snapshot for that gameroom — you'll have nothing to roll back to.
                </span>
              )}
            </>
          )}
          confirmLabel="Delete"
          onConfirm={() => handleSnapshotDelete(confirmSnapshotDelete)}
          onCancel={() => setConfirmSnapshotDelete(null)}
        />
      )}

      {confirmRestore && (
        <Dialog
          open
          onOpenChange={next => { if (!next) closeRestore(); }}
          tone="red"
          label="Restore"
          title="Restore Backup"
          description={(
            <>
              This will overwrite the live database with{' '}
              <span className="font-mono break-all text-primary">{confirmRestore}</span> and restart the server.
              This cannot be undone. Type the backup name to confirm.
            </>
          )}
          initialFocusRef={restoreNameRef}
          footer={(
            <>
              <Button variant="secondary" onClick={closeRestore}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => handleRestore(confirmRestore)}
                disabled={restoreConfirmText !== confirmRestore}
              >
                Restore
              </Button>
            </>
          )}
        >
          <TextInput
            ref={restoreNameRef}
            id="restore-backup-name"
            label="Backup name"
            value={restoreConfirmText}
            onChange={e => setRestoreConfirmText(e.target.value)}
            placeholder={confirmRestore}
            autoComplete="off"
          />
        </Dialog>
      )}

      {confirmDelete && (
        <ConfirmDialog
          open
          title="Delete Backup"
          message={(
            <>
              Permanently delete <span className="font-mono break-all text-primary">{confirmDelete}</span>?
              This removes the backup and cannot be undone.
              {backups.length === 1 && (
                <span className="block mt-2 text-neon-amber">This is your only backup — you'll have none left.</span>
              )}
            </>
          )}
          confirmLabel="Delete"
          onConfirm={() => handleDelete(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </PageShell>
  );
}
