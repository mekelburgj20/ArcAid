import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Camera, ClipboardPaste, Image as ImageIcon } from 'lucide-react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import ArcaidPage from '../components/parts/ArcaidPage';
import Panel, { PanelGroup } from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { SkeletonRows } from '../components/parts/Skeleton';
import SubmissionSheet from '../components/SubmissionSheet';
import GameChooser, { type ChosenGame } from '../components/share/GameChooser';
import { PHOTO_TOO_BIG, preparePhoto } from '../lib/preparePhoto';
import { canPasteWithButton, onPhotoPaste, readPhotoFromClipboard } from '../lib/pastePhoto';
import {
  dropPhoto, heldPhoto, holdPhoto, onPhotoDroppedElsewhere, settlePhoto, stashPhoto, takeStashedPhoto,
  type HeldPhoto,
} from '../lib/sharePhoto';
import { useSubmissionResume } from '../hooks/useSubmissionResume';
import { scorePagePath } from '../lib/submissionResume';

/**
 * B19 - `/share`: a score photo you already took, then which game it is for.
 *
 * The photo arrives here three ways: pasted or picked on this page, pasted on
 * any other page (`PhotoPasteHost`), or shared from the phone's share sheet
 * (the service worker stashes it, then sends the player here). `lib/sharePhoto`
 * holds it. Nothing is uploaded on this page: choosing a table opens the usual
 * `SubmissionSheet` with the photo in it, and that sheet's own routes do all
 * the checking.
 */

/** `?problem=` from the service worker or the server: what happened to a share, and what to do now. */
const SHARE_PROBLEMS: Record<string, string> = {
  'not-ready': "Arcaid wasn't ready to take a shared photo yet, so it didn't arrive. Share it again, or choose it here.",
  'no-photo': 'No photo came with that share. Share a photo, or choose one here.',
  empty: 'That photo came through empty. Share it again, or choose it here.',
  'not-photo': "That file isn't a photo. Arcaid takes JPEG, PNG, WebP and HEIC photos.",
  'too-big': PHOTO_TOO_BIG,
  'not-kept': "This phone didn't let Arcaid keep the photo. It may be out of space. Choose the photo here instead.",
};
const ONE_AT_A_TIME = 'You shared several photos. Arcaid takes one at a time and kept the first.';
const STASH_FAILED = "This browser can't keep the photo while you log in. Log in anyway, then add the photo again.";

interface ShownPhoto extends HeldPhoto { preview: string }

export default function ShareIntake() {
  const { discordUser, loginWithDiscord, loginWithGoogle } = useViewerAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const [photo, setPhoto] = useState<ShownPhoto | null>(null);
  /** Looking for a photo an earlier page load left, or reading a new one. */
  const [busy, setBusy] = useState(true);
  const [problem, setProblem] = useState<string | null>(() => SHARE_PROBLEMS[params.get('problem') ?? ''] ?? null);
  const [note, setNote] = useState<string | null>(() => (params.get('more') ? ONE_AT_A_TIME : null));
  const [chosen, setChosen] = useState<(ChosenGame & { photo: HeldPhoto | null }) | null>(null);
  /** B52: the form the player logged in from opens again, once its photo has been looked for. */
  const { resume, done: resumeDone } = useSubmissionResume();
  const open = resume ? (!busy && { target: resume.target, roomSlug: resume.roomSlug, photo }) : chosen;
  const closeForm = () => { setChosen(null); resumeDone(); };

  const cameraRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stashRefused = useRef(false);
  /** Counts photos offered, so a slow one never lands on top of a newer one. */
  const offer = useRef(0);

  // The message is read once; a reload or a bookmark of the page starts clean.
  useEffect(() => {
    if (params.has('problem') || params.has('more')) setParams({}, { replace: true });
  }, [params, setParams]);

  const preview = photo?.preview;
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const show = useCallback((next: HeldPhoto) => {
    setPhoto({ ...next, preview: URL.createObjectURL(next.file) });
  }, []);

  /** A photo picked or pasted here: it replaces the one before it, once it is known to be usable. */
  const accept = useCallback(async (file: File) => {
    const mine = ++offer.current;
    setBusy(true);
    setProblem(null);
    setNote(null);
    const prepared = await preparePhoto(file);
    if (mine !== offer.current) return;
    setBusy(false);
    if (prepared.ok) show(holdPhoto(prepared.file));
    else setProblem(prepared.message);
  }, [show]);

  // The photo that was already waiting: held by this page load, or stashed by an earlier one.
  useEffect(() => {
    const mine = ++offer.current;
    void (async () => {
      const waiting = heldPhoto() ?? await takeStashedPhoto();
      const prepared = waiting ? await preparePhoto(waiting.file) : null;
      if (mine !== offer.current) return;
      setBusy(false);
      if (!waiting || !prepared) return;
      if (prepared.ok) {
        settlePhoto(waiting.id, prepared.file);
        show({ id: waiting.id, file: prepared.file });
      } else {
        setProblem(prepared.message);
        void dropPhoto(waiting.id);
      }
    })();
    return () => { offer.current += 1; };
  }, [show]);

  useEffect(() => onPhotoPaste(file => {
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return false;
    void accept(file);
    return true;
  }), [accept]);

  useEffect(() => onPhotoDroppedElsewhere(id => {
    setPhoto(now => (now && (id === null || now.id === id) ? null : now));
    setNote(id === null
      ? 'You signed out in another tab, so the photo was removed here too.'
      : 'That photo was submitted or removed in another tab.');
  }), []);

  const remove = (why: string | null = null) => {
    offer.current += 1;
    if (photo) void dropPhoto(photo.id);
    setPhoto(null);
    setBusy(false);
    setProblem(why);
    setNote(null);
  };

  const paste = async () => {
    setProblem(null);
    const pasted = await readPhotoFromClipboard();
    if (pasted.ok) await accept(pasted.file);
    else setProblem(pasted.message);
  };

  /** The login leaves this page, so the photo waits in the browser's own storage meanwhile. */
  const logIn = async (login: (slug: string, path?: string) => void) => {
    if (photo && !stashRefused.current && !(await stashPhoto(photo))) {
      stashRefused.current = true;
      setProblem(STASH_FAILED);
      return;
    }
    login('__global__', '/share');
  };

  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void accept(file);
  };

  const photoButtons = (
    <div className="flex flex-wrap gap-3">
      <Button className="min-h-11" onClick={() => cameraRef.current?.click()}>
        <Camera size={18} aria-hidden="true" /> Take a photo
      </Button>
      <Button variant="secondary" className="min-h-11" onClick={() => fileRef.current?.click()}>
        <ImageIcon size={18} aria-hidden="true" /> Choose a photo
      </Button>
      {canPasteWithButton() && (
        <Button variant="secondary" className="min-h-11" onClick={() => { void paste(); }}>
          <ClipboardPaste size={18} aria-hidden="true" /> Paste a photo
        </Button>
      )}
    </div>
  );

  return (
    <ArcaidPage
      title="Submit a photo"
      width="column"
      overlays={open && (
        <SubmissionSheet
          target={open.target}
          resume={resume ?? undefined}
          roomSlug={open.roomSlug}
          initialPhoto={open.photo?.file}
          onScorePosted={() => {
            // The form outlives the photo: what it shows next is the result.
            setChosen(open);
            resumeDone();
            if (open.photo) void dropPhoto(open.photo.id);
            setPhoto(null);
            setNote('Your score is in. You can submit another photo.');
          }}
          onClose={closeForm}
          onSubmitted={() => navigate(scorePagePath(open.target, open.roomSlug, localStorage.getItem('arcaid-player-name') || ''))}
        />
      )}
    >
      {/* `capture` opens the camera itself; without it Android's picker has no camera (see SubmissionSheet). */}
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" onChange={pick} className="hidden" aria-label="Take a photo" />
      <input ref={fileRef} type="file" accept="image/*" onChange={pick} className="hidden" aria-label="Choose a photo" />

      <PanelGroup id="share-photo" tone="cyan" title="1. Your photo" sub="A photo of the score you already took. It stays on this device until you submit it.">
        <Panel wide title="Photo">
          {problem && <p className="text-sm ink-danger mb-3" role="alert">{problem}</p>}
          {note && <p className="text-sm text-primary mb-3" role="status">{note}</p>}
          {busy ? <SkeletonRows count={1} label="Getting the photo" /> : photo ? (
            <>
              <img
                src={photo.preview}
                alt="The score photo to submit"
                onError={() => remove("That file doesn't open as a photo. Choose another one.")}
                className="block max-w-full max-h-56 sm:max-h-80 object-contain rounded-lg border border-border mb-4"
              />
              <Button variant="secondary" className="min-h-11" onClick={() => remove()}>Remove photo</Button>
            </>
          ) : photoButtons}
        </Panel>
      </PanelGroup>

      {(photo || !discordUser) && (
        <PanelGroup id="share-game" tone="pink" title="2. Where it goes" sub="Pick the table you played, then type the score.">
          <Panel wide title={discordUser ? 'Table' : 'Log in'}>
            {discordUser && photo ? (
              <GameChooser onChoose={game => setChosen({ ...game, photo })} />
            ) : (
              <>
                <p className="text-sm text-primary mb-4">
                  {photo
                    ? 'Log in to submit this score. The photo waits here and you come back to this page.'
                    : 'Log in to submit a score. You come back to this page.'}
                </p>
                <div className="flex flex-wrap gap-3">
                  <Button className="min-h-11" onClick={() => { void logIn(loginWithDiscord); }}>Log in with Discord</Button>
                  <Button variant="secondary" className="min-h-11" onClick={() => { void logIn(loginWithGoogle); }}>Log in with Google</Button>
                </div>
              </>
            )}
          </Panel>
        </PanelGroup>
      )}
    </ArcaidPage>
  );
}
