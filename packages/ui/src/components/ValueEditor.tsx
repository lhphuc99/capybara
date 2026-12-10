import { useMemo, useState, type ReactNode } from 'react';
import { formatBytes, parseJson } from '../format';
import { focusOnMount } from '../listKeys';
import { CopyButton } from './CopyButton';
import { JsonTree } from './JsonTree';

/**
 * A value to read as a JSON tree or as text, and to edit where `onSave` is given: a storage key's today, a mocked
 * response's body later. JSON stays as compact as it came; the editor indents it for reading only.
 */
export function ValueEditor({
  title,
  size,
  value,
  serialized,
  truncated,
  note,
  onSave,
  onRemove,
  removeLabel = 'Delete',
  removeConfirm,
  children,
}: {
  title: string;
  size?: number;
  value: string | null;
  /** `value` is the JSON of a `SerializedValue` (a Date, a Map, binary data): drawn as values, never edited. */
  serialized?: boolean;
  /** Only the beginning of the value is here. */
  truncated?: boolean;
  /** Why the value cannot be edited, or anything else to know before editing it. */
  note?: string;
  onSave?: (value: string) => Promise<unknown>;
  onRemove?: () => Promise<unknown>;
  removeLabel?: string;
  /** Asked before removing. */
  removeConfirm?: string;
  /** Shown under the value, as a cookie's attributes. */
  children?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = value ?? '';
  const parsed = useMemo(() => parseJson(text), [text]);
  const tree = parsed.ok && (serialized || !raw);

  const save = async () => {
    let next = draft;
    // Keep minified JSON minified; the editor pretty-prints it for reading only.
    if (parsed.ok && !text.includes('\n')) {
      const edited = parseJson(draft);
      if (edited.ok) next = JSON.stringify(edited.value);
    }
    setBusy(true);
    try {
      await onSave?.(next);
      setEditing(false);
      setError(null);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (removeConfirm && !window.confirm(removeConfirm)) return;
    setBusy(true);
    try {
      await onRemove?.();
    } catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className={children ? 'editor with-extra' : 'editor'}>
      <div className="editor-head">
        <strong className="editor-key" title={title}>
          {title}
        </strong>
        {size !== undefined && <span className="note">{formatBytes(size)}</span>}
        <div className="pane-actions">
          {!editing && value !== null && (
            <CopyButton
              className="btn small"
              label={`Copy the value of ${title}`}
              // The tree view copies indented JSON; Raw copies the value exactly as stored.
              text={() => (parsed.ok && !raw ? JSON.stringify(parsed.value, null, 2) : text)}
            >
              Copy
            </CopyButton>
          )}
          {!editing && parsed.ok && !serialized && (
            <button type="button" className="btn small" onClick={() => setRaw(!raw)}>
              {raw ? 'Tree' : 'Raw'}
            </button>
          )}
          {onSave && !editing && (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setDraft(parsed.ok ? JSON.stringify(parsed.value, null, 2) : text);
                setEditing(true);
              }}
            >
              Edit
            </button>
          )}
          {onRemove && (
            <button type="button" className="btn small danger" onClick={remove} disabled={busy}>
              {removeLabel}
            </button>
          )}
        </div>
      </div>
      {note && <p className="note editor-note">{note}</p>}
      {error && <p className="callout error">{error}</p>}
      {editing ? (
        <>
          <textarea className="editor-text" value={draft} onChange={(event) => setDraft(event.target.value)} spellCheck={false} ref={focusOnMount} />
          <div className="editor-actions">
            <button type="button" className="btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="button" className="btn primary" onClick={save} disabled={busy}>
              Save
            </button>
          </div>
        </>
      ) : (
        <div className="editor-view">
          {value === null ? (
            <p className="note">null</p>
          ) : tree ? (
            <JsonTree value={parsed.value} raw={!serialized} expandDepth={2} />
          ) : (
            <pre className="code">{text}</pre>
          )}
        </div>
      )}
      {truncated && <p className="callout">This value is over 1 MB; only the beginning is shown.</p>}
      {children}
    </div>
  );
}
