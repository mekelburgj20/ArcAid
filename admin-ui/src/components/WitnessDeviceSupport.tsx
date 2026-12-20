import { useCallback, useEffect, useState } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { Download, FileText, Send, Trash2 } from 'lucide-react';

/**
 * W99 / W100 — per-device support controls under a paired device on Account
 * Settings: pull the device's logs, and (a cabinet only) choose how it
 * updates itself. W102: a desktop (Castcade) device gets the log controls
 * with its own wording and no update switches; Castcade updates itself.
 * W105: a received bundle keeps Download logs (with when it arrived) next to
 * "Get fresh logs"; the fresh bundle replaces it on the server when it lands.
 * Authenticates with the player token, like the rest of the Witness block.
 */

export type WitnessSupportDevice = {
    atgamesUniqueId: string;
    deviceType?: 'atgames' | 'desktop';
    appVersion?: string | null;
    autoUpdate?: boolean;
    testBuilds?: boolean;
    stagedVersion?: string | null;
    offeredVersion?: string | null;
    /** W134: the build numbers beside them, shown while Test builds is on; an older server omits them. */
    stagedBuild?: number | null;
    offeredBuild?: number | null;
    logsSupported?: boolean;
    /** W103: staged version is above the running one; an older server omits it. */
    updatePending?: boolean;
};

type LogRequest = {
    id: string;
    deviceId: string;
    status: 'pending' | 'ready' | 'failed' | 'expired';
    requestedAt: string;
    readyAt: string | null;
    sizeBytes: number | null;
    failReason: string | null;
    expiresAt: string;
    sharedAt: string | null;
};

const POLL_MS = 5000;

function formatSize(bytes: number | null): string {
    if (bytes == null) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** W105 - when a bundle arrived, date AND time, so its age is obvious next to Download. */
function formatReceived(iso: string): string {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export default function WitnessDeviceSupport({ device, playerToken, onChanged }: {
    device: WitnessSupportDevice;
    playerToken: string | null;
    onChanged?: () => void;
}) {
    const id = device.atgamesUniqueId;
    const isCabinet = device.deviceType !== 'desktop';
    const logsSupported = device.logsSupported === true;
    const auth = { Authorization: `Bearer ${playerToken}` };

    // W105 (fresh logs): this device's requests, newest first. The newest says
    // what is happening now (waiting, failed, expired); the newest READY one is
    // the bundle to download, kept on screen while a fresh request waits.
    const [mine, setMine] = useState<LogRequest[]>([]);
    const latest = mine[0] ?? null;
    const bundle = mine.find(r => r.status === 'ready') ?? null;
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [autoUpdate, setAutoUpdate] = useState(device.autoUpdate !== false);
    const [testBuilds, setTestBuilds] = useState(device.testBuilds === true);
    // The server's value wins whenever it changes (e.g. after a save).
    const autoUpdateChanged = useDepsChanged([device.autoUpdate]);
    if (autoUpdateChanged) setAutoUpdate(device.autoUpdate !== false);
    const testBuildsChanged = useDepsChanged([device.testBuilds]);
    if (testBuildsChanged) setTestBuilds(device.testBuilds === true);

    // State is set in the response callback, after the read answers (X8.2).
    const load = useCallback(() => fetch('/api/me/witness/log-requests', {
        headers: { Authorization: `Bearer ${playerToken}` },
    })
        .then(async res => {
            if (!res.ok) return;
            const body = await res.json();
            const list: LogRequest[] = Array.isArray(body?.requests) ? body.requests : [];
            setMine(list.filter(r => r.deviceId === id));
        })
        .catch(() => { /* the controls simply show no request */ }), [id, playerToken]);

    const active = logsSupported;
    useEffect(() => { if (active && playerToken) void load(); }, [active, playerToken, load]);

    const pending = latest?.status === 'pending';
    useEffect(() => {
        if (!pending) return;
        const t = setInterval(() => { void load(); }, POLL_MS);
        return () => clearInterval(t);
    }, [pending, load]);

    if (!isCabinet && !logsSupported) return null;

    const requestLogs = async () => {
        setBusy(true); setError(null);
        try {
            const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(id)}/log-requests`, {
                method: 'POST', headers: auth,
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || 'Could not ask your cabinet for its logs');
            }
            const body = await res.json();
            const made: LogRequest | null = body.request ?? null;
            if (made) setMine(prev => [made, ...prev.filter(r => r.id !== made.id)]);
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const download = async (r: LogRequest) => {
        setBusy(true); setError(null);
        try {
            const res = await fetch(`/api/me/witness/log-requests/${encodeURIComponent(r.id)}/download`, { headers: auth });
            if (!res.ok) throw new Error('Could not download the logs');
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
            setError((err as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const shareLogs = async (r: LogRequest) => {
        setBusy(true); setError(null);
        try {
            const res = await fetch(`/api/me/witness/log-requests/${encodeURIComponent(r.id)}/share`, {
                method: 'POST',
                headers: { ...auth, 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            if (!res.ok) throw new Error('Could not send the logs to Arcaid support');
            const body = await res.json();
            const sent: LogRequest | null = body.request ?? null;
            if (sent) setMine(prev => prev.map(x => (x.id === sent.id ? sent : x)));
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const removeLogs = async (r: LogRequest) => {
        setBusy(true); setError(null);
        try {
            const res = await fetch(`/api/me/witness/log-requests/${encodeURIComponent(r.id)}`, {
                method: 'DELETE', headers: auth,
            });
            if (!res.ok) throw new Error('Could not remove the logs');
            setMine(prev => prev.filter(x => x.id !== r.id));
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const saveUpdates = async (patch: { autoUpdate?: boolean; testBuilds?: boolean }) => {
        setError(null);
        try {
            const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(id)}/updates`, {
                method: 'PATCH',
                headers: { ...auth, 'Content-Type': 'application/json' },
                body: JSON.stringify(patch),
            });
            if (!res.ok) throw new Error('Could not save the update setting');
            onChanged?.();
        } catch (err) {
            setError((err as Error).message);
            setAutoUpdate(device.autoUpdate !== false);
            setTestBuilds(device.testBuilds === true);
        }
    };

    // W103: the server's `updatePending` (staged is above the running version) wins; an older server omits it.
    const staged = device.stagedVersion && (device.updatePending ?? device.stagedVersion !== device.appVersion) ? device.stagedVersion : null;
    const offered = !staged && device.offeredVersion ? device.offeredVersion : null;
    // W134: builds of one version look alike without their number, which only Test builds can meet.
    const buildText = (build?: number | null) => (device.testBuilds === true && build ? ` build ${build}` : '');

    return (
        <div className="mt-2 pt-2 border-t border-border space-y-2" data-testid="witness-device-support">
            {!logsSupported ? (
                <p className="text-xs text-muted">Log download needs Arcaid Witness 1.1.0 or newer on this cabinet.</p>
            ) : (
                <div className="space-y-1">
                    {(latest?.status === 'failed' || latest?.status === 'expired') && (
                        <>
                            {latest?.status === 'expired' && (
                                <p className="text-xs text-rose-400">
                                    {isCabinet
                                        ? 'Your cabinet did not answer. Check it is on and online, open the Arcaid Witness tile once, then try again.'
                                        : 'Castcade did not answer. Check Castcade 0.2.41 or newer is running on that PC, then try again.'}
                                </p>
                            )}
                            {latest?.status === 'failed' && (
                                <p className="text-xs text-rose-400">
                                    {isCabinet ? 'Your cabinet' : 'Castcade'} could not send its logs ({latest.failReason || 'unknown reason'}). Try again.
                                </p>
                            )}
                        </>
                    )}
                    {pending && (
                        <p className="text-xs text-muted">
                            {isCabinet
                                ? 'Asked your cabinet for its logs. It answers within about 2 minutes while it is switched on and the Witness has been opened since it was last powered on.'
                                : 'Asked Castcade on that PC for its logs. It answers within about 2 minutes while Castcade 0.2.41 or newer is running.'}
                            {bundle && ' The logs below stay until the new ones arrive and replace them.'}
                        </p>
                    )}
                    {bundle && (
                        <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void download(bundle)}
                                    className="px-2 py-1 rounded border border-border text-xs text-primary hover:border-neon-cyan/50 cursor-pointer inline-flex items-center gap-1"
                                >
                                    <Download size={12} /> Download logs
                                </button>
                                <span className="text-xs text-muted" data-testid="witness-logs-received">
                                    received {formatReceived(bundle.readyAt ?? bundle.requestedAt)} · {formatSize(bundle.sizeBytes)} · kept until {new Date(bundle.expiresAt).toLocaleDateString()}
                                </span>
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void removeLogs(bundle)}
                                    className="px-2 py-1 rounded border border-border text-xs text-muted hover:text-rose-400 hover:border-rose-500/40 cursor-pointer inline-flex items-center gap-1"
                                >
                                    <Trash2 size={12} /> Remove logs
                                </button>
                            </div>
                            {bundle.sharedAt ? (
                                <p className="text-xs text-neon-cyan">
                                    Sent to Arcaid support on {new Date(bundle.sharedAt).toLocaleDateString()}.
                                </p>
                            ) : (
                                <div className="space-y-1">
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void shareLogs(bundle)}
                                        className="px-2 py-1 rounded border border-border text-xs text-primary hover:border-neon-cyan/50 cursor-pointer inline-flex items-center gap-1"
                                    >
                                        <Send size={12} /> Send to Arcaid support
                                    </button>
                                    <p className="text-xs text-faint">
                                        {isCabinet
                                            ? "Sends this cabinet's Witness log and VPX play records to the Arcaid team. You can still download or remove them."
                                            : "Sends Castcade's logs, its VR layer log and recent table journals from that PC to the Arcaid team. You can still download or remove them."}
                                    </p>
                                </div>
                            )}
                        </div>
                    )}
                    {/* W105: always offered (waiting disables it); with a bundle here it asks for fresh logs, which replace it on arrival. */}
                    <button
                        type="button"
                        disabled={busy || pending}
                        onClick={() => void requestLogs()}
                        className="px-2 py-1 rounded border border-border text-xs text-muted hover:text-primary hover:border-neon-cyan/50 cursor-pointer inline-flex items-center gap-1"
                    >
                        <FileText size={12} /> {bundle ? 'Get fresh logs' : 'Get logs'}
                    </button>
                </div>
            )}

            {/* W105 (v2.251.0) status words in the kit roles: cyan done, pink attention (a build on the stick waiting for the tile), red a problem. */}
            {isCabinet && logsSupported && (
                <div className="space-y-1">
                    <label className="flex items-center gap-2 text-xs text-primary cursor-pointer">
                        <input
                            type="checkbox"
                            checked={autoUpdate}
                            onChange={e => { setAutoUpdate(e.target.checked); void saveUpdates({ autoUpdate: e.target.checked }); }}
                        />
                        Update this cabinet automatically
                    </label>
                    <label className={`flex items-center gap-2 text-xs ${autoUpdate ? 'text-primary cursor-pointer' : 'text-faint'}`}>
                        <input
                            type="checkbox"
                            checked={testBuilds}
                            disabled={!autoUpdate}
                            onChange={e => { setTestBuilds(e.target.checked); void saveUpdates({ testBuilds: e.target.checked }); }}
                        />
                        Get test builds early
                    </label>
                    {staged && (
                        <p className="text-xs text-neon-magenta">
                            Version {staged}{buildText(device.stagedBuild)} is on the stick. Open the tile on the cabinet to finish the update.
                        </p>
                    )}
                    {offered && (
                        <p className="text-xs text-muted">
                            Version {offered}{buildText(device.offeredBuild)} is available. Your cabinet downloads it by itself while no table is running.
                        </p>
                    )}
                </div>
            )}

            {error && <p className="text-xs text-rose-400">{error}</p>}
        </div>
    );
}
