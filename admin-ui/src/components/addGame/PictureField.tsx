import { useEffect, useRef, useState } from 'react';
import Button from '../parts/Button';
import { buttonClasses } from '../parts/buttonClasses';

/**
 * An optional picture for a catalogue game: a native file input behind a label
 * that wears the shared button, the chosen file's preview and its name. The
 * server decides what is a picture (PNG, JPEG or WebP, by its bytes).
 */
export default function PictureField({ id, label = 'Picture', file, onChange, disabled }: {
  id: string;
  label?: string;
  file: File | null;
  onChange: (file: File | null) => void;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);

  // Frees the last preview when another takes its place, or the field goes.
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const choose = (next: File | null) => {
    setPreview(next ? URL.createObjectURL(next) : null);
    onChange(next);
  };

  const clear = () => {
    if (input.current) input.current.value = '';
    choose(null);
  };

  return (
    <div className="part-field">
      <span className="part-field__label" id={`${id}-label`}>
        {label} <span className="part-field__opt">(optional)</span>
      </span>
      <div className="flex flex-wrap items-center gap-3">
        {file && preview && <img src={preview} alt="The picture you chose" className="h-16 w-16 rounded object-cover border border-border" />}
        <label
          htmlFor={id}
          className={`${buttonClasses('secondary', 'sm')} focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-neon-cyan ${disabled ? 'opacity-50' : ''}`}
        >
          <input
            ref={input}
            id={id}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            aria-labelledby={`${id}-label`}
            disabled={disabled}
            onChange={e => choose(e.target.files?.[0] ?? null)}
          />
          {file ? 'Choose another' : 'Choose a picture'}
        </label>
        {file && (
          <>
            <span className="text-xs text-muted break-all min-w-0">{file.name}</span>
            <Button variant="secondary" size="xs" onClick={clear} disabled={disabled}>Remove</Button>
          </>
        )}
      </div>
      <p className="part-field__hint">PNG, JPEG or WebP. You can leave it out.</p>
    </div>
  );
}
