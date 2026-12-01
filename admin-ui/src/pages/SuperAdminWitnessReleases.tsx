import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken } from '../lib/api';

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
  const [logs, setLogs] = useState<SharedLog[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoBusy, setVideoBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get<ReleasesResponse>('/admin/witness/releases'));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const loadLogs = useCallback(async () => {
    try {
      const body = await api.get<{ logs: SharedLog[] }>('/admin/witness/shared-logs');
      setLogs(Array.isArray(body?.logs) ? body.logs : []);
      setLogError(null);
    } catch (err) {
      setLogError((err as Error).message);
    }
  }, []);
  useEffect(() => { void loadLogs(); }, [loadLogs]);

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
    if (channel === 'stable' && !window.confirm(
      `Offer ${label(r)} to every cabinet with automatic updates on?${r.build ? ` No other build of ${r.version} can be released after this.` : ''}`,
    )) return;
    try {
      await api.patch(`/admin/witness/releases/${encodeURIComponent(r.version)}/${r.build}`, { channel });
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (r: Release) => {
    if (!window.confirm(`Delete release ${label(r)}? Its file is removed from the server.`)) return;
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
      setFile(null); setSig(''); setNotes('');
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
  const inputCls = 'bg-raised border border-border rounded px-2 py-1 text-sm text-primary w-full';

  return (
    <div>
      <h1 className="font-display text-2xl font-bold text-primary mb-2">Witness releases and logs</h1>
      <p className="text-sm text-muted mb-6">
        Logs players sent to Arcaid support, and the signed Arcaid Witness builds for AtGames cabinets and who is offered each one.
      </p>
      {error && <p className="text-sm text-rose-400 mb-4">{error}</p>}

      <h2 className="text-sm font-medium text-primary mb-2">Logs players sent</h2>
      {logError && <p className="text-sm text-rose-400 mb-2">{logError}</p>}
      <ul className="mb-8 space-y-2" data-testid="shared-logs">
        {(logs ?? []).map(l => (
          <li key={l.id} className="border border-border rounded p-3 text-sm flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-primary font-medium break-words">{l.playerName}</div>
              <div className="text-xs text-muted break-words">
                {l.deviceModelName || 'Unknown cabinet'} (…{l.deviceTail}) · Witness {l.appVersion || 'unknown version'} · sent {new Date(l.sharedAt).toLocaleDateString()} · {formatSize(l.sizeBytes)} · kept until {new Date(l.expiresAt).toLocaleDateString()}
              </div>
              {l.note && <div className="text-xs text-primary whitespace-pre-wrap break-words">{l.note}</div>}
            </div>
            <button
              type="button"
              aria-label={`Download log from ${l.playerName}`}
              onClick={() => void downloadLog(l)}
              className="px-2 py-1 rounded border border-border text-xs text-primary hover:border-neon-cyan/50 cursor-pointer"
            >
              Download
            </button>
          </li>
        ))}
        {logs && logs.length === 0 && <li className="text-sm text-muted">No logs sent yet.</li>}
      </ul>

      <h2 className="text-sm font-medium text-primary mb-2">Install video link</h2>
      <div className="mb-8 max-w-lg space-y-2">
        <input
          aria-label="Install video link"
          value={videoUrl}
          onChange={e => setVideoUrl(e.target.value)}
          placeholder="https://"
          className={inputCls}
        />
        <p className="text-xs text-faint">
          Shown on the install guide and beside the Get Arcaid Witness button. Leave empty to hide it.
        </p>
        {videoError && <p className="text-sm text-rose-400" role="alert">{videoError}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={videoBusy}
            onClick={() => void saveVideo(videoUrl)}
            className="px-3 py-1.5 rounded border border-border text-sm text-primary hover:border-neon-cyan/50 cursor-pointer disabled:opacity-50"
          >
            Save
          </button>
          <button
            type="button"
            disabled={videoBusy}
            onClick={() => void saveVideo('')}
            className="px-3 py-1.5 rounded border border-border text-sm text-muted hover:text-primary cursor-pointer disabled:opacity-50"
          >
            Clear
          </button>
        </div>
      </div>

      <h2 className="text-sm font-medium text-primary mb-2">Releases</h2>

      <p className="text-xs text-faint mb-3 max-w-2xl">
        Test builds goes to every cabinet whose player turned Test builds on, and takes any number of builds of a version. Everyone takes one build of a version, for good: a later fix is the next version.
      </p>
      <div className="overflow-x-auto mb-8">
        <table className="w-full text-sm text-left">
          <thead>
            <tr className="text-xs text-muted border-b border-border">
              <th className="py-2 pr-3">Version</th>
              <th className="py-2 pr-3">Channel</th>
              <th className="py-2 pr-3">Size</th>
              <th className="py-2 pr-3">SHA-256</th>
              <th className="py-2 pr-3">Uploaded</th>
              <th className="py-2 pr-3">Notes</th>
              <th className="py-2" />
            </tr>
          </thead>
          <tbody>
            {releases.map(r => (
              <tr key={`${r.version}+${r.build}`} className="border-b border-border align-top">
                <td className="py-2 pr-3 font-mono text-primary">{label(r)}</td>
                <td className="py-2 pr-3">
                  <select
                    aria-label={`Channel for ${label(r)}`}
                    value={r.channel}
                    onChange={e => void changeChannel(r, e.target.value as Channel)}
                    className="bg-raised border border-border rounded px-2 py-1 text-xs text-primary cursor-pointer"
                  >
                    {(Object.keys(CHANNEL_LABEL) as Channel[]).map(c => (
                      <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>
                    ))}
                  </select>
                </td>
                <td className="py-2 pr-3 text-muted">{formatSize(r.size)}</td>
                <td className="py-2 pr-3 font-mono text-xs text-muted">{r.sha256.slice(0, 12)}</td>
                <td className="py-2 pr-3 text-muted">{new Date(r.uploadedAt).toLocaleDateString()}</td>
                <td className="py-2 pr-3 text-muted break-words max-w-xs">{r.notes}</td>
                <td className="py-2">
                  <button
                    type="button"
                    aria-label={`Delete ${label(r)}`}
                    onClick={() => void remove(r)}
                    className="px-2 py-1 rounded border border-border text-xs text-muted hover:text-rose-400 hover:border-rose-500/40 cursor-pointer"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {data && releases.length === 0 && (
              <tr><td colSpan={7} className="py-3 text-muted">No releases uploaded yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <h2 className="text-sm font-medium text-primary mb-2">Cabinets by version</h2>
      <ul className="mb-8 space-y-1 text-sm text-muted">
        {(data?.devicesByVersion ?? []).map(d => (
          <li key={`${d.version || 'none'}+${d.build ?? ''}`}>
            <span className="font-mono text-primary">{d.version ? label(d) : 'never reported'}</span>: {d.count}
          </li>
        ))}
        {data && data.devicesByVersion.length === 0 && <li>No cabinets paired.</li>}
      </ul>

      <h2 className="text-sm font-medium text-primary mb-2">Upload a release</h2>
      <form onSubmit={upload} className="max-w-lg space-y-3">
        <label className="block text-xs text-muted">
          Program file (ELF)
          <input
            type="file"
            onChange={e => setFile(e.target.files?.[0] ?? null)}
            className="block mt-1 text-sm text-primary"
          />
        </label>
        <label className="block text-xs text-muted">
          Signatures (both lines: AW1 and AW2)
          <textarea value={sig} onChange={e => setSig(e.target.value)} rows={3} className={`${inputCls} mt-1 font-mono`} />
        </label>
        <label className="block text-xs text-muted">
          Notes (optional)
          <input value={notes} onChange={e => setNotes(e.target.value)} className={`${inputCls} mt-1`} />
        </label>
        {uploadError && <p className="text-sm text-rose-400">{uploadError}</p>}
        <button
          type="submit"
          disabled={uploading || !file || !sig.trim()}
          className="px-3 py-1.5 rounded border border-border text-sm text-primary hover:border-neon-cyan/50 cursor-pointer disabled:opacity-50"
        >
          {uploading ? 'Uploading…' : 'Upload release'}
        </button>
        <p className="text-xs text-faint">
          Sign a build first: npm run witness-release -- sign --elf &lt;path&gt;. The version and build are read from the file. A new release starts as Draft and is offered to nobody.
        </p>
      </form>
    </div>
  );
}
