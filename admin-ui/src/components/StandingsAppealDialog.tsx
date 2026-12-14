import { useEffect, useState } from 'react';
import Dialog from './parts/Dialog';
import Button from './parts/Button';
import { TextArea } from './parts/Field';
import { SkeletonRows } from './parts/Skeleton';
import LoadFailedNotice from './LoadFailedNotice';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { formatScore } from '../lib/format';
import { appealDateText, APPEAL_NOTE_MAX, type AppealForm, type StandingsNote } from '../lib/standings';

const HEADING = 'mt-5 mb-1 text-sm font-semibold text-primary';
const POLL_MS = 5000;

function nameList(names: string[]): string {
    if (names.length < 2) return names[0] ?? '';
    return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** Where the logs stand, in one plain line; null when a bundle is here. */
function logsText(form: AppealForm): string | null {
    const { device, request, bundle } = form;
    if (bundle) return null;
    if (!device) return 'Arcaid has no record of which device sent this score, so there are no logs to appeal with.';
    const cabinet = device.kind === 'cabinet';
    if (device.state === 'unpaired') {
        return `The ${cabinet ? 'cabinet' : 'PC'} that sent this score is not paired with your account any more. Pair it again under Arcaid Witness in your Account Settings, then come back here for its logs.`;
    }
    if (device.state === 'not_owner') {
        const who = nameList(device.owners);
        return `Only an owner of this ${cabinet ? 'cabinet' : 'PC'} can get its logs. ${who ? `Ask ${who}` : 'Ask its owner'} to make you an owner too, then come back here.`;
    }
    if (device.state === 'unsupported') return 'This cabinet needs Arcaid Witness 1.1.0 or newer to send its logs. Update it, then come back here.';
    if (request?.status === 'pending') {
        return cabinet
            ? 'Asked the cabinet for its logs. It answers within about 2 minutes while it is switched on and the Witness has been opened since it was last powered on. You can close this and come back.'
            : 'Asked Castcade on that PC for its logs. It answers within about 2 minutes while Castcade 0.2.41 or newer is running. You can close this and come back.';
    }
    if (request?.status === 'expired') {
        return cabinet
            ? 'The cabinet did not answer. Check it is on and online, open the Arcaid Witness tile once, then try again.'
            : 'Castcade did not answer. Check Castcade 0.2.41 or newer is running on that PC, then try again.';
    }
    if (request?.status === 'failed') {
        return `${cabinet ? 'The cabinet' : 'Castcade'} could not send its logs (${request.failReason || 'unknown reason'}). Try again.`;
    }
    if (request?.status === 'ready') return 'The logs you have are from before this game reached Arcaid, so they cannot show it. Get fresh ones.';
    return `An appeal needs the logs of the ${cabinet ? 'cabinet' : 'PC'} that recorded the game. They show how it was set up.`;
}

/**
 * B32.3 - appeal a score the Arcaid standard left out of Witness only. The logs
 * come first (the same request as "Get logs" under the device), and what
 * sending them means stands above the button that does it.
 */
export default function StandingsAppealDialog({ scoreId, playerToken, onClose, onSent }: {
    scoreId: string;
    playerToken: string | null;
    onClose: () => void;
    onSent: (note: StandingsNote) => void;
}) {
    const url = `/api/me/standings/appeals/${encodeURIComponent(scoreId)}`;
    const auth = { Authorization: `Bearer ${playerToken}` };
    const [form, setForm] = useState<AppealForm | null>(null);
    /** The server said no before there was a form: the score is gone, or it passes now. */
    const [refused, setRefused] = useState<string | null>(null);
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const { load, phase } = useRetryingLoad(
        async () => {
            const res = await fetch(url, { headers: auth });
            // 404 and 409 are answers, not failures: nothing to try again for.
            if (res.status === 404 || res.status === 409) {
                setRefused((await res.json().catch(() => ({}))).error || 'This score cannot be appealed.');
                return new Response('null');
            }
            return res;
        },
        async res => { const body = await res.json(); if (body) setForm(body); },
        scoreId,
    );
    useEffect(() => { load(); }, [load, scoreId]);

    const waiting = form?.request?.status === 'pending' && !form.bundle;
    useEffect(() => {
        if (!waiting) return;
        const t = setInterval(load, POLL_MS);
        return () => clearInterval(t);
    }, [waiting, load]);

    const act = async (what: () => Promise<Response>, onOk: (body: unknown) => void, fallback: string) => {
        setBusy(true); setError(null);
        try {
            const res = await what();
            const body = await res.json().catch(() => ({}));
            if (res.ok) onOk(body);
            else { setError((body as { error?: string }).error || fallback); load(); }
        } catch {
            setError(fallback);
        } finally {
            setBusy(false);
        }
    };
    const getLogs = () => act(
        () => fetch(`/api/me/witness/devices/${encodeURIComponent(form!.device!.id)}/log-requests`, { method: 'POST', headers: auth }),
        load, 'Could not ask the device for its logs. Try again.',
    );
    const send = () => act(
        () => fetch(url, {
            method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ log_request_id: form!.bundle!.id, ...(note.trim() ? { note: note.trim() } : {}) }),
        }),
        body => onSent(body as StandingsNote), 'Could not send the appeal. Try again.',
    );

    const open = !!form && !form.appeal && !!form.appeal_until && !refused;
    const ready = open && !!form.bundle;
    const logs = form && logsText(form);
    const device = form?.device?.kind === 'pc' ? 'PC' : 'cabinet';

    return (
        <Dialog
            open
            onOpenChange={next => { if (!next) onClose(); }}
            label="Arcaid Points, Witness only"
            title="Appeal this score"
            size="md"
            sheet
            footer={(
                <>
                    <Button variant="secondary" onClick={onClose}>{open ? 'Cancel' : 'Close'}</Button>
                    {open && (
                        <Button disabled={!ready || busy} onClick={() => void send()}>
                            {form.bundle?.sharedAt ? 'Send appeal' : 'Send appeal and logs'}
                        </Button>
                    )}
                </>
            )}
        >
            {refused ? (
                <p className="text-sm text-primary" role="status">{refused}</p>
            ) : !form ? (
                phase === 'retrying'
                    ? <LoadFailedNotice what="this score" onRetry={load} className="py-8" />
                    : <SkeletonRows count={2} label="Loading this score" />
            ) : (
                <>
                    <p className="text-sm text-primary">
                        <span className="font-semibold">{form.name}</span>{' '}
                        <span className="tabular-nums">{formatScore(form.score)}</span>
                    </p>
                    <h3 className={HEADING}>Why it was not verified</h3>
                    <ul className="list-disc space-y-1 pl-4 text-sm leading-relaxed text-muted">
                        {form.reasons.map(r => <li key={r}>{r}</li>)}
                    </ul>
                    {!open ? (
                        <p className="mt-5 text-sm text-primary">
                            {form.appeal
                                ? 'This score has already been appealed.'
                                : 'A score can be appealed for 7 days after the game. That time is over.'}
                        </p>
                    ) : (
                        <>
                            <p className="mt-3 text-sm leading-relaxed text-muted">
                                If that is wrong, the Arcaid team can look at the logs and decide. One appeal per score, until {appealDateText(form.appeal_until!)}.
                            </p>
                            <h3 className={HEADING}>The {device}'s logs</h3>
                            <div aria-live="polite" className="text-sm leading-relaxed">
                                {logs
                                    ? <p className="text-muted">{logs}</p>
                                    : <p className="text-primary">Received {appealDateText(form.bundle!.readyAt ?? form.bundle!.requestedAt)}. Ready to send.</p>}
                            </div>
                            {!form.bundle && form.device?.state === 'ok' && (
                                <Button variant="secondary" size="sm" className="mt-2 min-h-11 px-4" disabled={busy || waiting} onClick={() => void getLogs()}>
                                    {waiting ? 'Waiting for the logs' : form.request ? 'Get fresh logs' : 'Get the logs'}
                                </Button>
                            )}
                            {form.bundle && (
                                <>
                                    <p className="mt-2 text-sm leading-relaxed text-primary" data-testid="appeal-consent">
                                        {form.bundle.sharedAt
                                            ? `Arcaid support already has these logs. Sending this appeal points them at this score. The logs cover every recent game on the ${device}, also those of other people who played on it.`
                                            : `Sending this appeal also sends the ${device}'s logs to Arcaid support. They cover every recent game on the ${device}, also those of other people who played on it.`}
                                    </p>
                                    <TextArea
                                        id="appeal-note"
                                        className="mt-5"
                                        label="Note"
                                        optional
                                        hint={`Anything that helps, like what you changed on the ${device}. ${APPEAL_NOTE_MAX - note.length} characters left.`}
                                        maxLength={APPEAL_NOTE_MAX}
                                        value={note}
                                        onChange={e => setNote(e.target.value)}
                                    />
                                </>
                            )}
                            {error && <p className="mt-3 text-sm ink-danger" role="alert">{error}</p>}
                        </>
                    )}
                </>
            )}
        </Dialog>
    );
}
