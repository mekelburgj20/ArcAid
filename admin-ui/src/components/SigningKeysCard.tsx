import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useToast } from './Toast';
import Button from './parts/Button';
import { TextInput } from './parts/Field';
import Panel from './parts/Panel';
import { SkeletonRows } from './parts/Skeleton';
import ConfirmModal from './ConfirmModal';
import { parseServerDate } from '../lib/format';

export type SigningKey = {
  id: number;
  source: string;
  algorithm: string;
  publicKey: string;
  validFrom: string;
  validUntil: string | null;
  note: string | null;
  createdAt: string;
  active: boolean;
};

/** The only source today: the Legends Unchained ScoreServer that signs VPX score records on the cabinet. */
const SOURCE_LABEL: Record<string, string> = {
  'lu-scoreserver': 'Legends Unchained launcher',
};

function when(stamp: string | null): string {
  if (!stamp) return '';
  const d = parseServerDate(stamp);
  return d ? d.toLocaleString() : stamp;
}

/**
 * Super-admin signing keys (W72, v2.205.0) - the public keys a forwarded score
 * record may be signed with. Today that is the Legends Unchained launcher: its
 * ScoreServer signs each VPX game record on the cabinet, the Witness forwards
 * the record with the score, and a record that verifies and matches the score
 * earns the "Launcher-signed" badge.
 *
 * Paste the key exactly as LU publishes it (base64 of the raw 32-byte Ed25519
 * public key). To rotate: add the new key, then retire the old one. A retired
 * key stops verifying from that moment; keys are never edited or deleted.
 */
export default function SigningKeysCard() {
  const { toast } = useToast();
  const [keys, setKeys] = useState<SigningKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [note, setNote] = useState('');
  const [retiring, setRetiring] = useState<SigningKey | null>(null);

  // Bumped after every write; the effect below re-reads the list.
  const [reloadTick, setReloadTick] = useState(0);
  const load = () => setReloadTick(t => t + 1);

  useEffect(() => {
    let cancelled = false;
    api.get<{ keys: SigningKey[] }>('/admin/signing-keys')
      .then(data => { if (!cancelled) setKeys(data.keys); })
      .catch(() => { if (!cancelled) toast('Failed to load signing keys', 'error'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reloadTick, toast]);

  const add = async () => {
    if (!newKey.trim()) return;
    setBusy(true);
    try {
      await api.post('/admin/signing-keys', {
        source: 'lu-scoreserver',
        public_key: newKey.trim(),
        note: note.trim() || null,
      });
      toast('Signing key added', 'success');
      setNewKey('');
      setNote('');
      load();
    } catch (err) {
      toast((err as Error).message || 'Could not add the key', 'error');
    } finally {
      setBusy(false);
    }
  };

  const retire = async (key: SigningKey) => {
    setRetiring(null);
    setBusy(true);
    try {
      await api.post(`/admin/signing-keys/${key.id}/retire`, {});
      toast('Signing key retired', 'success');
      load();
    } catch (err) {
      toast((err as Error).message || 'Could not retire the key', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel wide title="Signing keys">
      <p className="mb-5 text-sm text-muted">
        The Legends Unchained launcher signs its own record of every VPX game on a cabinet. A score whose
        record matches a key here shows "Launcher-signed". To change keys, add the new one, then retire the old one.
      </p>

      {loading ? (
        <div className="mb-5"><SkeletonRows count={2} label="Loading signing keys" /></div>
      ) : keys.length > 0 ? (
        <div className="space-y-2 mb-5" data-testid="signing-key-list">
          {keys.map(k => (
            <div key={k.id} className="rounded bg-raised/60 px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-sm text-primary">{SOURCE_LABEL[k.source] ?? k.source}</span>
                  <span
                    className={`text-xs px-1.5 py-0.5 rounded ${k.active ? 'bg-neon-green/10 text-neon-green' : 'bg-deep text-faint'}`}
                    data-testid={`signing-key-state-${k.id}`}
                  >
                    {k.active ? 'Active' : k.validUntil ? 'Retired' : 'Not active yet'}
                  </span>
                </div>
                {k.active && (
                  <Button variant="danger" size="xs" onClick={() => setRetiring(k)} disabled={busy}>Retire</Button>
                )}
              </div>
              <p className="font-mono text-xs text-muted break-all mt-1">{k.publicKey}</p>
              <p className="text-xs text-faint mt-1">
                From {when(k.validFrom)}
                {k.validUntil ? ` until ${when(k.validUntil)}` : ''}
                {k.note ? ` - ${k.note}` : ''}
              </p>
            </div>
          ))}
        </div>
      ) : (
        <p className="mb-5 text-sm text-muted">No signing keys yet. Until one is added, no score is badged as launcher-signed.</p>
      )}

      <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
        <TextInput
          id="signing-key-public"
          label="Public key"
          hint="Base64, exactly as Legends Unchained publishes it."
          autoComplete="off"
          value={newKey}
          onChange={e => setNewKey(e.target.value)}
        />
        <TextInput
          id="signing-key-note"
          label="Note"
          optional
          hint="For example, where the key was published."
          autoComplete="off"
          value={note}
          onChange={e => setNote(e.target.value)}
        />
      </div>
      <Button variant="secondary" className="mt-4" onClick={add} disabled={busy || !newKey.trim()}>
        {busy ? 'Saving...' : 'Add key'}
      </Button>

      {retiring && (
        <ConfirmModal
          title="Retire this key?"
          message="Scores signed with this key will no longer be badged as launcher-signed from now on. This cannot be undone."
          confirmLabel="Retire"
          onConfirm={() => retire(retiring)}
          onCancel={() => setRetiring(null)}
        />
      )}
    </Panel>
  );
}
