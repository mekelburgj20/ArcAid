import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import type { JumpItem } from '../components/parts/JumpList';
import Button from '../components/parts/Button';
import { Select, TextArea, TextInput } from '../components/parts/Field';
import { SkeletonRows } from '../components/parts/Skeleton';

/**
 * Super-admin -> Witness releases and logs (W99/W100): the logs players chose
 * to send to Arcaid support, then the signed Arcaid Witness cabinet
 * builds the server can offer, which channel each is on, and how many
 * cabinets run each version. A new release starts as Draft (offered to nobody).
 * W134 (ADR 0049): a release is a version and a build, both read from the file
 * by the server. Test builds takes any number of builds of a version; Everyone
 * takes one, for good. Build 0 = uploaded before releases had builds.
 */

type Channel = 'draft' | 'beta' | 'stable';
type Release = {
  version: string; build: number; channel: Channel; size: number; sha256: string;
  notes: string | null; uploadedAt: string;
};
type SharedLog = {
  id: string; playerName: string; deviceModelName: string | null; appVersion: string | null;
  deviceTail: string; sharedAt: string; readyAt: string; sizeBytes: number; note: string | null; expiresAt: string;
};
type MusicTrack = { id: string; name: string; size: number; sha256: string; uploadedAt: string };
type MusicResponse = { tracks: MusicTrack[]; maxTracks: number; maxBytes: number };
type ReleasesResponse = {
  releases: Release[];
  devicesByVersion: { version: string; build?: number | null; count: number }[];
};

const CHANNEL_LABEL: Record<Channel, string> = { draft: 'Draft', beta: 'Test builds', stable: 'Everyone' };

const UPLOAD_ERRORS: Record<string, string> = {
  VERSION_EXISTS: 'That build is already uploaded.',
  NOT_ELF: 'That file is not an ELF program.',
  BUILD_ID_MISSING: 'That file does not say which version and build it is. Builds from 1.4.0 do.',
  BUILD_ID_MULTIPLE: 'That file names its version and build more than once, so it cannot be released.',
  SIGNATURE_INVALID: 'The signatures do not match this file. Sign the build again and paste both lines (AW1 and AW2).',
  TOO_LARGE: 'That file is larger than 16 MB.',
};

const JUMP: JumpItem[] = [
  { id: 'support', title: 'Player logs', tone: 'pink' },
  { id: 'releases', title: 'Releases', tone: 'cyan' },
  { id: 'cabinet', title: 'On the cabinet', tone: 'violet' },
];

const ROW = 'rounded bg-raised/60 px-3 py-3 text-sm';
const LIST = 'm-0 list-none space-y-2 p-0';

function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** "1.4.0 build 2"; a release from before builds is just its version. */
function label(r: { version: string; build?: number | null }): string {
  return r.build ? `${r.version} build ${r.build}` : r.version;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : `${Math.round(bytes / 1024)} KB`;
}

export default function SuperAdminWitnessReleases() {
  const [data, setData] = useState<ReleasesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [sig, setSig] = useState('');
  const [notes, setNotes] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [logs, setLogs] = useState<SharedLog[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoBusy, setVideoBusy] = useState(false);
  const [music, setMusic] = useState<MusicResponse | null>(null);
  const [musicError, setMusicError] = useState<string | null>(null);
  const [musicFile, setMusicFile] = useState<File | null>(null);
  const [musicName, setMusicName] = useState('');
  const [musicBusy, setMusicBusy] = useState(false);
  const [musicInputKey, setMusicInputKey] = useState(0);
  const [ask, confirmDialog] = useConfirm();

  // These reads set state in their promise callbacks, after they answer (X8.2).
  const load = useCallback(() => api.get<ReleasesResponse>('/admin/witness/releases')
    .then(body => {
      setData(body);
      setError(null);
    })
    .catch((err: unknown) => setError((err as Error).message)), []);
  useEffect(() => { void load(); }, [load]);

  const loadLogs = useCallback(() => api.get<{ logs: SharedLog[] }>('/admin/witness/shared-logs')
    .then(body => {
      setLogs(Array.isArray(body?.logs) ? body.logs : []);
      setLogError(null);
    })
    .catch((err: unknown) => setLogError((err as Error).message)), []);
  useEffect(() => { void loadLogs(); }, [loadLogs]);

  const applyMusic = (body: MusicResponse | undefined) => setMusic({
    tracks: Array.isArray(body?.tracks) ? body.tracks : [],
    maxTracks: typeof body?.maxTracks === 'number' ? body.maxTracks : 8,
    maxBytes: typeof body?.maxBytes === 'number' ? body.maxBytes : 16 * 1024 * 1024,
  });
  const loadMusic = async () => {
    try {
      applyMusic(await api.get<MusicResponse>('/admin/witness/music'));
    } catch (err) {
      setMusicError((err as Error).message);
    }
  };
  useEffect(() => {
    let live = true;
    api.get<MusicResponse>('/admin/witness/music')
      .then(body => { if (live) applyMusic(body); })
      .catch(err => { if (live) setMusicError((err as Error).message); });
    return () => { live = false; };
  }, []);

  const uploadMusic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!musicFile) return;
    setMusicBusy(true); setMusicError(null);
    try {
      const fd = new FormData();
      if (musicName.trim()) fd.append('name', musicName.trim());
      fd.append('file', musicFile);
      await api.upload('/admin/witness/music', fd);
      setMusicFile(null); setMusicName(''); setMusicInputKey(k => k + 1);
      await loadMusic();
    } catch (err) {
      setMusicError((err as Error).message);
    } finally {
      setMusicBusy(false);
    }
  };

  const removeMusic = async (t: MusicTrack) => {
    if (!await ask({ title: `Remove the track ${t.name}?`, message: 'It is removed from the server. Cabinets that already have it keep it.', confirmLabel: 'Remove' })) return;
    setMusicError(null);
    try {
      await api.delete(`/admin/witness/music/${encodeURIComponent(t.id)}`);
      await loadMusic();
    } catch (err) {
      setMusicError((err as Error).message);
    }
  };

  useEffect(() => {
    let live = true;
    api.get<{ videoUrl: string | null }>('/admin/witness/guide')
      .then(body => { if (live && typeof body?.videoUrl === 'string') setVideoUrl(body.videoUrl); })
      .catch(err => { if (live) setVideoError((err as Error).message); });
    return () => { live = false; };
  }, []);

  const saveVideo = async (value: string) => {
    setVideoBusy(true); setVideoError(null);
    try {
      const body = await api.put<{ videoUrl: string | null }>('/admin/witness/guide', { videoUrl: value.trim() === '' ? null : value.trim() });
      setVideoUrl(body?.videoUrl ?? '');
    } catch (err) {
      const code = err instanceof ApiError ? String((err.body as { error?: string } | undefined)?.error ?? '') : '';
      setVideoError(code === 'VIDEO_URL_INVALID' || (err instanceof ApiError && err.status === 400)
        ? 'Enter a full https:// address.'
        : (err as Error).message);
    } finally {
      setVideoBusy(false);
    }
  };

  const downloadLog = async (l: SharedLog) => {
    setLogError(null);
    try {
      const token = getToken();
      const res = await fetch(`/api/admin/witness/shared-logs/${encodeURIComponent(l.id)}/download`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error('Could not download that log (it may have been removed)');
      const blob = await res.blob();
      const cd = res.headers?.get?.('Content-Disposition') ?? '';
      const m = /filename="?([^";]+)"?/i.exec(cd);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = m?.[1] || 'arcaid-witness-logs.tar.gz';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setLogError((err as Error).message);
    }
  };

  const changeChannel = async (r: Release, channel: Channel) => {
    if (channel === r.channel) return;
    if (channel === 'stable' && !await ask({
      title: `Offer ${label(r)} to every cabinet with automatic updates on?`,
      message: r.build ? `No other build of ${r.version} can be released after this.` : 'Cabinets install it on their own.',
      confirmLabel: 'Offer to everyone',
      tone: 'pink',
    })) return;
    try {
      await api.patch(`/admin/witness/releases/${encodeURIComponent(r.version)}/${r.build}`, { channel });
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (r: Release) => {
    if (!await ask({ title: `Delete release ${label(r)}?`, message: 'Its file is removed from the server.', confirmLabel: 'Delete' })) return;
    try {
      await api.delete(`/admin/witness/releases/${encodeURIComponent(r.version)}/${r.build}`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const upload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setUploading(true); setUploadError(null);
    try {
      const fd = new FormData();
      fd.append('sig', sig.trim());
      if (notes.trim()) fd.append('notes', notes.trim());
      fd.append('file', file);
      await api.upload('/admin/witness/releases', fd);
      setFile(null); setSig(''); setNotes(''); setFileInputKey(k => k + 1);
      await load();
    } catch (err) {
      const msg = (err as Error).message;
      const code = err instanceof ApiError ? String((err.body as { code?: string }).code ?? '') : '';
      // api.upload keeps only the server's message, so also look for a code inside it.
      const inMsg = Object.keys(UPLOAD_ERRORS).find(k => msg.includes(k));
      setUploadError(UPLOAD_ERRORS[code] ?? (inMsg ? UPLOAD_ERRORS[inMsg] : msg));
    } finally {
      setUploading(false);
    }
  };

  const releases = [...(data?.releases ?? [])].sort((a, b) => cmpVersion(a.version, b.version) || b.build - a.build);

  return (
    <PageShell width="admin">
      {confirmDialog}
      <PageTitle title="Witness releases and logs" sub="Logs players sent to support, and the cabinet builds Arcaid offers." />
      <PageShell width="admin" jump={JUMP} className="mt-6">
        <PanelGroup id="support" tone="pink" title="Player logs" sub="Sent from a cabinet, on purpose, by its player.">
          <Panel wide title="Logs players sent">
            {logError && <p className="mt-0 mb-3 text-sm ink-danger" role="alert">{logError}</p>}
            {!logs && !logError && <SkeletonRows label="Loading logs" />}
            {logs && logs.length === 0 && <p className="m-0 text-sm text-muted">No logs sent yet.</p>}
            {logs && logs.length > 0 && (
              <ul className={LIST} data-testid="shared-logs">
                {logs.map(l => (
                  <li key={l.id} className={`${ROW} flex flex-wrap items-start justify-between gap-3`}>
                    <div className="min-w-0 flex-1 basis-60 wrap-anywhere">
                      <div className="font-medium text-primary">{l.playerName}</div>
                      <div className="text-[13px] text-muted">
                        {l.deviceModelName || 'Unknown cabinet'} (…{l.deviceTail}) · Witness {l.appVersion || 'unknown version'} · sent {new Date(l.sharedAt).toLocaleDateString()} · {formatSize(l.sizeBytes)} · kept until {new Date(l.expiresAt).toLocaleDateString()}
                      </div>
                      {l.note && <div className="mt-1 whitespace-pre-wrap text-primary">{l.note}</div>}
                    </div>
                    <Button variant="secondary" size="xs" aria-label={`Download log from ${l.playerName}`} onClick={() => void downloadLog(l)}>
                      Download
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="releases" tone="cyan" title="Releases" sub="The signed Arcaid Witness builds, and who is offered each one.">
          <Panel wide title="Builds">
            <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
              Test builds goes to every cabinet whose player turned Test builds on, and takes any number of builds of a version. Everyone takes one build of a version, for good: a later fix is the next version.
            </p>
            {error && <p className="mt-0 mb-3 text-sm ink-danger" role="alert">{error}</p>}
            {!data && !error && <SkeletonRows label="Loading releases" />}
            {data && releases.length === 0 && <p className="m-0 text-sm text-muted">No releases uploaded yet.</p>}
            {releases.length > 0 && (
              <ul className={LIST} aria-label="Releases">
                {releases.map((r, i) => (
                  <li key={`${r.version}+${r.build}`} className={`${ROW} flex flex-wrap items-end justify-between gap-x-4 gap-y-3`}>
                    <div className="min-w-0 flex-1 basis-60">
                      <div className="font-medium text-primary" data-testid="release-name">{label(r)}</div>
                      <div className="text-[13px] text-muted">
                        {formatSize(r.size)} · uploaded {new Date(r.uploadedAt).toLocaleDateString()} · SHA-256 <span className="font-mono">{r.sha256.slice(0, 12)}</span>
                      </div>
                      {r.notes && <div className="mt-1 whitespace-pre-wrap text-muted wrap-anywhere">{r.notes}</div>}
                    </div>
                    <div className="flex flex-wrap items-end gap-3">
                      <Select
                        id={`release-channel-${i}`}
                        label="Offered to"
                        aria-label={`Channel for ${label(r)}`}
                        value={r.channel}
                        onChange={e => void changeChannel(r, e.target.value as Channel)}
                        className="w-44"
                      >
                        {(Object.keys(CHANNEL_LABEL) as Channel[]).map(c => (
                          <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>
                        ))}
                      </Select>
                      <Button variant="danger" size="xs" aria-label={`Delete ${label(r)}`} onClick={() => void remove(r)} className="mb-1.5">
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Upload a release">
            <form onSubmit={upload} className="space-y-4">
              <p className="m-0 text-sm text-muted">
                Sign the build first: <code className="font-mono text-primary wrap-anywhere">npm run witness-release -- sign --elf &lt;path&gt;</code>. The version and build are read from the file. A new release starts as Draft and is offered to nobody.
              </p>
              <FileInput key={fileInputKey} id="release-file" label="Program file (ELF)" onPick={setFile} />
              <TextArea id="release-sig" label="Signatures (both lines: AW1 and AW2)" value={sig} onChange={e => setSig(e.target.value)} rows={3} />
              <TextInput id="release-notes" label="Notes" optional value={notes} onChange={e => setNotes(e.target.value)} />
              {uploadError && <p className="m-0 text-sm ink-danger" role="alert">{uploadError}</p>}
              <Button type="submit" size="sm" disabled={uploading || !file || !sig.trim()}>
                {uploading ? 'Uploading…' : 'Upload release'}
              </Button>
            </form>
          </Panel>

          <Panel title="Cabinets by version">
            {!data && !error && <SkeletonRows label="Loading cabinets" />}
            {data && data.devicesByVersion.length === 0 && <p className="m-0 text-sm text-muted">No cabinets paired.</p>}
            {data && data.devicesByVersion.length > 0 && (
              <ul className="m-0 list-none space-y-1 p-0 text-sm text-muted">
                {data.devicesByVersion.map(d => (
                  <li key={`${d.version || 'none'}+${d.build ?? ''}`}>
                    <span className="text-primary">{d.version ? label(d) : 'never reported'}</span>: {d.count}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="cabinet" tone="violet" title="On the cabinet" sub="What every cabinet is given besides the program.">
          <Panel title="Install video">
            <TextInput
              id="install-video"
              label="Install video link"
              value={videoUrl}
              onChange={e => setVideoUrl(e.target.value)}
              placeholder="https://"
              hint="Shown on the install guide and beside the Get Arcaid Witness button. Leave empty to hide it."
              error={videoError}
            />
            <div className="mt-3 flex gap-2">
              <Button size="sm" disabled={videoBusy} onClick={() => void saveVideo(videoUrl)}>Save</Button>
              <Button variant="secondary" size="sm" disabled={videoBusy} onClick={() => void saveVideo('')}>Clear</Button>
            </div>
          </Panel>

          <Panel title="Tile music" testId="tile-music">
            <p className="mt-0 mb-2 text-sm text-muted">
              Every cabinet on 1.5.0 or later downloads each track once, into the music folder on its stick, while its tile is open. A player can delete a track there and it does not come back. Removing one here only stops new cabinets getting it. To send a changed track, give it a new name.
            </p>
            <p className="mt-0 mb-2 text-sm text-primary">
              {music ? `${music.tracks.length} of ${music.maxTracks} tracks` : musicError ? 'The tracks could not be loaded' : 'Loading tracks'}
            </p>
            {music && music.tracks.length === 0 && <p className="mt-0 mb-4 text-sm text-muted">No tracks uploaded yet.</p>}
            {music && music.tracks.length > 0 && (
              <ul className={`${LIST} mb-4!`} aria-label="Tracks">
                {music.tracks.map(t => (
                  <li key={t.id} className={`${ROW} flex flex-wrap items-center justify-between gap-3`}>
                    <div className="min-w-0">
                      <div className="font-medium text-primary wrap-anywhere">{t.name}</div>
                      <div className="text-[13px] text-muted">{formatMb(t.size)} · uploaded {new Date(t.uploadedAt).toLocaleDateString()}</div>
                    </div>
                    <Button variant="danger" size="xs" aria-label={`Remove ${t.name}`} onClick={() => void removeMusic(t)}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
            <form onSubmit={uploadMusic} className="space-y-4">
              <FileInput
                key={musicInputKey} id="music-file" label="MP3 file" accept=".mp3,audio/mpeg" onPick={setMusicFile}
                hint={`Up to ${music?.maxTracks ?? 8} tracks, ${formatMb(music?.maxBytes ?? 16 * 1024 * 1024)} each.`}
              />
              <TextInput id="music-name" label="Name" optional value={musicName} onChange={e => setMusicName(e.target.value)} hint="Leave empty to use the file's name." />
              {musicError && <p className="m-0 text-sm ink-danger" role="alert">{musicError}</p>}
              <Button type="submit" size="sm" disabled={musicBusy || !musicFile}>{musicBusy ? 'Uploading…' : 'Upload track'}</Button>
            </form>
          </Panel>
        </PanelGroup>
      </PageShell>
    </PageShell>
  );
}

/** The browser's own file picker, under a field's label. */
function FileInput({ id, label: text, hint, accept, onPick }: {
  id: string;
  label: string;
  hint?: string;
  accept?: string;
  onPick: (f: File | null) => void;
}) {
  return (
    <div className="part-field">
      <label className="part-field__label" htmlFor={id}>{text}</label>
      <input
        id={id}
        type="file"
        accept={accept}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={e => onPick(e.target.files?.[0] ?? null)}
        className="part-focus block w-full min-w-0 rounded text-sm text-muted file:mr-3 file:min-h-9 file:cursor-pointer file:rounded file:border file:border-solid file:border-border file:bg-raised file:px-3 file:py-1 file:text-[13px] file:text-primary pointer-coarse:file:min-h-11"
      />
      {hint && <p className="part-field__hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}
