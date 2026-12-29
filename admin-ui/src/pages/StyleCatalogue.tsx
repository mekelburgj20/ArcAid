import { useState, useEffect, useCallback, useContext, type ReactNode } from 'react';
import { Image } from 'lucide-react';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { Segments } from '../components/tournamentFormParts';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { SearchInput, TextInput } from '../components/parts/Field';
import GamePickerModal from '../components/GamePickerModal';
import ImageCropper from '../components/ImageCropper';
import { useToast } from '../components/Toast';
import { api } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { resizeImageToMaxBox } from '../lib/imageResize';
import { RoomContext } from '../contexts/RoomContext';

interface Style {
  id: string;
  iscored_style_id: number | null;
  name: string;
  author: string;
  notes: string;
  has_background: number;
  has_header: number;
  source: string;
  created_at: string;
}

const PAGE_SIZE = 50;

export default function StyleCatalogue() {
  const { toast } = useToast();
  const roomCtx = useContext(RoomContext);
  const isSuperAdmin = !roomCtx;
  const [styles, setStyles] = useState<Style[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [previewStyle, setPreviewStyle] = useState<Style | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [importing, setImporting] = useState(false);
  const [applyTarget, setApplyTarget] = useState<Style | null>(null);
  const [ask, confirmDialog] = useConfirm();

  // The read sets state only in its promise callbacks (X8.2).
  const readStyles = useCallback((q: string, off: number) => api.get<{ styles: Style[]; total: number }>(
    `/styles?q=${encodeURIComponent(q)}&limit=${PAGE_SIZE}&offset=${off}`
  )
    .then(data => {
      setStyles(data.styles);
      setTotal(data.total);
      setFailed(false);
    })
    .catch(() => setFailed(true))
    .finally(() => setLoading(false)), []);

  /** A reload after a change: loading while it reads. */
  const fetchStyles = (q: string, off: number) => {
    setLoading(true);
    return readStyles(q, off);
  };

  // A new search or page is loading from the render that asks for it.
  const pageChanged = useDepsChanged([query, offset]);
  if (pageChanged) setLoading(true);

  useEffect(() => {
    readStyles(query, offset);
  }, [query, offset, readStyles]);

  // Debounced search
  useEffect(() => {
    const timer = setTimeout(() => {
      setOffset(0);
      setQuery(searchInput);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const handleImport = async () => {
    setImporting(true);
    try {
      const result = await api.post<{ imported: number; total: number }>('/admin/styles/import', {});
      toast(`Imported ${result.imported} styles (${result.total} total in source)`, 'success');
      fetchStyles(query, 0);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = async (style: Style) => {
    if (!await ask({ title: `Delete style "${style.name}" by ${style.author}?`, message: 'It leaves the style catalogue for every room.', confirmLabel: 'Delete' })) return;
    try {
      await api.delete(`/admin/styles/${encodeURIComponent(style.id)}`);
      toast('Style deleted', 'success');
      fetchStyles(query, offset);
      if (previewStyle?.id === style.id) setPreviewStyle(null);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  // Upload path: super-admin uses /admin/styles/upload, room-admin uses /rooms/:roomId/admin/styles/upload
  const uploadPath = isSuperAdmin ? '/admin/styles/upload' : `/rooms/${roomCtx!.roomId}/admin/styles/upload`;

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.ceil(total / PAGE_SIZE);

  return (
    <PageShell width="admin">
      {confirmDialog}
      <PageTitle
        title="Style Catalogue"
        sub="Art for game cards, shared by every room."
        actions={<>
          <Button size="sm" onClick={() => setShowUpload(true)}>Upload</Button>
          {isSuperAdmin && (
            <Button variant="secondary" size="sm" onClick={handleImport} disabled={importing}>
              {importing ? 'Importing...' : 'Re-import iScored'}
            </Button>
          )}
        </>}
      />
      <div className="mt-6">
        <Panel title={`Styles (${total.toLocaleString()})`}>
          <SearchInput
            id="style-search" label="Search" className="mb-5 max-w-xl" placeholder="Game name or author"
            value={searchInput} onChange={e => setSearchInput(e.target.value)}
          />
          {failed ? (
            <p className="text-sm ink-danger" role="alert">Could not load the styles. Reload the page to try again.</p>
          ) : !loading && styles.length === 0 ? (
            <p className="text-sm text-muted">
              {query ? 'No styles match your search.' : isSuperAdmin ? 'No styles yet. Press Re-import iScored to fill the catalogue.' : 'No styles yet. Upload the first one.'}
            </p>
          ) : (
            <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5" aria-label="Styles" aria-busy={loading}>
              {loading
                ? Array.from({ length: 10 }, (_, i) => <li key={i} className="part-skel__bar h-56 rounded" />)
                : styles.map(style => (
                  <StyleCard
                    key={style.id}
                    style={style}
                    onClick={() => setPreviewStyle(style)}
                    onDelete={isSuperAdmin ? () => handleDelete(style) : undefined}
                    onApply={roomCtx ? () => setApplyTarget(style) : undefined}
                  />
                ))}
            </ul>
          )}

          {totalPages > 1 && !failed && (
            <nav aria-label="Pages" className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <span className="text-[13px] text-muted">Page {currentPage} of {totalPages}</span>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
                <Button variant="secondary" size="sm" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</Button>
              </div>
            </nav>
          )}
        </Panel>
      </div>

      {/* Preview Modal */}
      {previewStyle && (
        <StylePreviewModal
          style={previewStyle}
          onClose={() => setPreviewStyle(null)}
          onApply={roomCtx ? () => { setApplyTarget(previewStyle); setPreviewStyle(null); } : undefined}
        />
      )}

      {/* Apply to Game Modal */}
      {applyTarget && (
        <GamePickerModal
          styleName={applyTarget.name}
          styleId={applyTarget.id}
          onClose={() => setApplyTarget(null)}
          onApplied={() => {
            toast(`Style "${applyTarget.name}" applied`, 'success');
            setApplyTarget(null);
          }}
        />
      )}

      {/* Upload Modal */}
      {showUpload && (
        <UploadModal
          uploadPath={uploadPath}
          onClose={() => setShowUpload(false)}
          onUploaded={() => {
            setShowUpload(false);
            fetchStyles(query, offset);
          }}
        />
      )}
    </PageShell>
  );
}

// ─── Style Card ────────────────────────────────────────────────────────────────

function StyleCard({ style, onClick, onDelete, onApply }: { style: Style; onClick: () => void; onDelete?: () => void; onApply?: () => void }) {
  const bgUrl = style.has_background ? `/api/styles/images/backgrounds/${style.id}.png` : null;
  const headerUrl = style.has_header ? `/api/styles/images/headers/${style.id}.png` : null;

  return (
    <li className="flex min-w-0 flex-col rounded bg-raised/60">
      <button type="button" onClick={onClick} className="part-focus flex w-full flex-1 flex-col items-stretch justify-start cursor-pointer rounded border-0 bg-transparent p-0 text-left hover:bg-raised">
        <span
          className="relative block h-32 rounded-t bg-raised bg-cover bg-center"
          style={bgUrl ? { backgroundImage: `url(${bgUrl})` } : undefined}
        >
          {headerUrl && <img src={headerUrl} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-contain" />}
          {!bgUrl && !headerUrl && <span className="flex h-full items-center justify-center text-muted"><Image size={24} /></span>}
        </span>
        <span className="block px-3 pt-2 text-sm font-semibold text-primary wrap-anywhere">{style.name}</span>
        <span className="block px-3 pb-2 text-[13px] text-muted wrap-anywhere">by {style.author}</span>
      </button>
      {(onApply || onDelete) && (
        <div role="group" aria-label={`Actions for ${style.name}`} className="flex flex-wrap gap-2 px-3 pb-3">
          {onApply && <Button variant="secondary" size="xs" onClick={onApply}>Apply to game</Button>}
          {onDelete && <Button variant="danger" size="xs" onClick={onDelete}>Delete</Button>}
        </div>
      )}
    </li>
  );
}

// ─── Preview Modal ─────────────────────────────────────────────────────────────

function StylePreviewModal({ style, onClose, onApply }: { style: Style; onClose: () => void; onApply?: () => void }) {
  const bgUrl = style.has_background ? `/api/styles/images/backgrounds/${style.id}.png` : null;
  const headerUrl = style.has_header ? `/api/styles/images/headers/${style.id}.png` : null;

  return (
    <Dialog
      open
      onOpenChange={next => { if (!next) onClose(); }}
      size="md"
      label="Style"
      title={style.name}
      footer={onApply && (
        <Button onClick={onApply}>Apply to game</Button>
      )}
    >
      {/* Full preview */}
      <div
        className="rounded-lg overflow-hidden bg-black bg-cover bg-center relative"
        style={{
          minHeight: 280,
          ...(bgUrl ? { backgroundImage: `url(${bgUrl})` } : {}),
        }}
      >
        {headerUrl && (
          <img src={headerUrl} alt="" className="w-full object-contain" />
        )}
        {/* Sample scoreboard overlay */}
        <div className="absolute bottom-0 left-0 right-0 bg-black/60 p-3">
          <div className="text-xs text-yellow-400 font-bold">Player1</div>
          <div className="text-xs text-red-400">123,456,789</div>
        </div>
      </div>

      {/* Metadata */}
      <div className="pt-4 space-y-2 text-sm">
        <div className="flex justify-between gap-4">
          <span className="text-muted">Author</span>
          <span className="text-primary">{style.author}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="text-muted">Source</span>
          <span className="text-primary">{style.source === 'iscored' ? 'iScored Community' : 'Custom Upload'}</span>
        </div>
        {style.iscored_style_id && (
          <div className="flex justify-between gap-4">
            <span className="text-muted">iScored Style ID</span>
            <span className="text-primary">{style.iscored_style_id}</span>
          </div>
        )}
        <div className="flex justify-between gap-4">
          <span className="text-muted">Background</span>
          <span className="text-primary">{style.has_background ? 'Yes' : 'No'}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="text-muted">Game Identifier</span>
          <span className="text-primary">{style.has_header ? 'Yes' : 'No'}</span>
        </div>
        {style.notes && (
          <div>
            <span className="text-muted">Notes</span>
            <p className="text-primary mt-1">{style.notes}</p>
          </div>
        )}
        <div className="flex justify-between gap-4">
          <span className="text-muted">Catalogue ID</span>
          <span className="min-w-0 text-right font-mono text-[13px] text-muted wrap-anywhere">{style.id}</span>
        </div>
      </div>
    </Dialog>
  );
}

/** One picture of an upload: a button that opens the file picker, or the picked image with Remove. */
function ImageSlot({ title, hint, preview, alt, imgClass, onPick, onRemove, children }: {
  title: string; hint: string; preview: string | null; alt: string; imgClass: string;
  onPick: (file: File | null) => void; onRemove: () => void; children?: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <p className="part-field__label">{title}</p>
      <p className="text-[13px] text-muted">{hint}</p>
      {children}
      {preview ? (
        <>
          <img src={preview} alt={alt} className={`w-full rounded ${imgClass}`} />
          <Button variant="secondary" size="xs" aria-label={`Remove ${title.toLowerCase()}`} onClick={onRemove}>Remove</Button>
        </>
      ) : (
        <label className="flex min-h-20 cursor-pointer items-center justify-center rounded border border-dashed border-border text-sm text-primary hover:border-neon-cyan/50 focus-within:border-neon-cyan">
          <input
            type="file" accept="image/png,image/apng,image/jpeg,image/webp" className="sr-only"
            aria-label={title} onChange={e => onPick(e.target.files?.[0] || null)}
          />
          Choose an image
        </label>
      )}
    </div>
  );
}

// ─── Upload Modal ──────────────────────────────────────────────────────────────

function UploadModal({ uploadPath, onClose, onUploaded }: { uploadPath: string; onClose: () => void; onUploaded: () => void }) {
  const { toast } = useToast();
  const [name, setName] = useState('');
  const [author, setAuthor] = useState('');
  const [notes, setNotes] = useState('');
  const [bgFile, setBgFile] = useState<File | null>(null);
  const [headerFile, setHeaderFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [bgPreview, setBgPreview] = useState<string | null>(null);
  const [headerPreview, setHeaderPreview] = useState<string | null>(null);
  // Cropper state
  const [cropperSrc, setCropperSrc] = useState<string | null>(null);
  const [cropperTarget, setCropperTarget] = useState<'bg' | 'header' | null>(null);
  const [identifierShape, setIdentifierShape] = useState<'square' | 'wide'>('square');

  const cropping = cropperSrc !== null && cropperTarget !== null;
  const [ask, confirmDialog] = useConfirm();

  const MAX_SIZE = 30 * 1024 * 1024; // 30 MB

  const handleBgSelect = async (file: File | null) => {
    if (!file) { setBgFile(null); setBgPreview(null); return; }
    if (file.size > MAX_SIZE) {
      toast('Background image must be under 30 MB', 'error');
      return;
    }
    // Backgrounds skip the cropper — live render uses CSS cover.
    try {
      const blob = await resizeImageToMaxBox(file, 1920, 1920);
      setBgFile(new File([blob], 'background.png', { type: 'image/png' }));
      setBgPreview(URL.createObjectURL(blob));
    } catch (err) {
      toast((err as Error | undefined)?.message || 'Image processing failed', 'error');
    }
  };

  const handleHeaderSelect = (file: File | null) => {
    if (!file) { setHeaderFile(null); setHeaderPreview(null); return; }
    if (file.size > MAX_SIZE) {
      toast('Game identifier image must be under 30 MB', 'error');
      return;
    }
    // Open cropper
    const url = URL.createObjectURL(file);
    setCropperSrc(url);
    setCropperTarget('header');
  };

  const handleCropConfirm = (blob: Blob) => {
    const croppedUrl = URL.createObjectURL(blob);
    const croppedFile = new File([blob], cropperTarget === 'bg' ? 'background.png' : 'identifier.png', { type: 'image/png' });
    if (cropperTarget === 'bg') {
      setBgFile(croppedFile);
      setBgPreview(croppedUrl);
    } else {
      setHeaderFile(croppedFile);
      setHeaderPreview(croppedUrl);
    }
    setCropperSrc(null);
    setCropperTarget(null);
  };

  const handleCropCancel = () => {
    if (cropperSrc) URL.revokeObjectURL(cropperSrc);
    setCropperSrc(null);
    setCropperTarget(null);
  };

  const handleSubmit = async () => {
    if (!name.trim() || !author.trim() || (!bgFile && !headerFile)) {
      toast('Name, author, and at least one image are required', 'error');
      return;
    }

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('name', name.trim());
      formData.append('author', author.trim());
      formData.append('notes', notes.trim());
      if (bgFile) formData.append('background', bgFile);
      if (headerFile) formData.append('header', headerFile);

      await api.upload(uploadPath, formData);
      toast('Style uploaded successfully', 'success');
      onUploaded();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setUploading(false);
    }
  };

  // Escape, a press outside, the × and Cancel all come here. While cropping they leave the crop only;
  // an upload already on its way goes on, so there is nothing to discard.
  const requestClose = async () => {
    if (cropping) { handleCropCancel(); return; }
    const changed = !!(name.trim() || author.trim() || notes.trim() || bgFile || headerFile);
    if (changed && !uploading && !await ask({
      title: 'Discard your changes?', message: 'This style is not uploaded.', confirmLabel: 'Discard changes', tone: 'pink',
    })) return;
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={next => { if (!next) void requestClose(); }}
      size="md"
      label="Style"
      title="Upload Art Pack"
      footer={!cropping && (
        <>
          <Button variant="secondary" onClick={() => void requestClose()}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={uploading || !name.trim() || !author.trim() || (!bgFile && !headerFile)}>
            {uploading ? 'Uploading...' : 'Upload Style'}
          </Button>
        </>
      )}
    >
      {/* The cropper is a `fixed` full-screen overlay; the transform makes this box its screen, so it
          stays inside the dialog (focus, Escape). */}
      {cropping && (
        <div className="relative h-[60vh] min-h-80 overflow-hidden rounded transform-gpu" data-testid="style-cropper">
          <ImageCropper
            imageSrc={cropperSrc}
            aspectRatio={cropperTarget === 'bg' ? 16 / 9 : (identifierShape === 'square' ? 1 : 3)}
            maxOutputWidth={cropperTarget === 'bg' ? 1920 : 600}
            onConfirm={handleCropConfirm}
            onCancel={handleCropCancel}
          />
        </div>
      )}
      <div className={cropping ? 'hidden' : 'space-y-4'}>
        <TextInput id="style-upload-name" label="Style Name *" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Medieval Madness" />
        <TextInput id="style-upload-author" label="Author *" value={author} onChange={e => setAuthor(e.target.value)} placeholder="Your name" />
        <TextInput id="style-upload-notes" label="Notes" value={notes} onChange={e => setNotes(e.target.value)} placeholder="Optional description" />

        <p className="text-[13px] text-muted">Add a background, a game identifier, or both. PNG, APNG, JPEG or WebP, up to 30 MB each.</p>

        <ImageSlot
          title="Background image" hint="Fills the card behind the scores." preview={bgPreview} alt="Background preview"
          imgClass="h-32 object-cover" onPick={file => void handleBgSelect(file)} onRemove={() => void handleBgSelect(null)}
        />

        <ImageSlot
          title="Game identifier image" hint="The game's icon, thumbnail, side art or banner, depending on the card." preview={headerPreview} alt="Game identifier preview"
          imgClass="h-24 object-contain bg-raised" onPick={handleHeaderSelect} onRemove={() => handleHeaderSelect(null)}
        >
          <Segments
            label="Identifier shape" value={identifierShape} onChange={setIdentifierShape}
            options={[{ value: 'square', label: 'Square 1:1' }, { value: 'wide', label: 'Wide 3:1' }]}
          />
        </ImageSlot>
      </div>
      {confirmDialog}
    </Dialog>
  );
}
