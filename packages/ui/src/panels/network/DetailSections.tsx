import type { BodyPreview } from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import { CopyButton } from '../../components/CopyButton';
import { JsonTree } from '../../components/JsonTree';
import { formatBytes, parseJson } from '../../format';

/** `note` qualifies the title, as headers seen on the wire. */
export function KeyValues({ title, note, rows, empty }: { title: string; note?: string | false; rows: Array<[string, string]>; empty?: string }) {
  return (
    <div className="section">
      <h3>
        {title}
        {note && <span className="h3-note">{note}</span>}
      </h3>
      {rows.length === 0 ? (
        <p className="note">{empty ?? 'None'}</p>
      ) : (
        <dl className="kv">
          {rows.map(([key, value]) => (
            <div key={key} className="kv-row">
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

export function BodyView({
  body,
  empty,
  copyable,
  expandDepth = 2,
}: { body?: BodyPreview; empty: string; copyable?: boolean; expandDepth?: number }) {
  const [raw, setRaw] = useState(false);
  const parsed = useMemo(() => (body?.text !== undefined ? parseJson(body.text) : { ok: false as const }), [body]);

  if (!body) return <p className="note">{empty}</p>;
  if (body.text === undefined) {
    return (
      <div className="section">
        <p className="note">
          {body.summary ?? body.kind} {body.size !== undefined && `· ${formatBytes(body.size)}`} · not captured as text
        </p>
      </div>
    );
  }

  return (
    <div className="section">
      <div className="body-meta">
        <span className="note">
          {body.contentType ?? (body.kind === 'form' ? 'form data' : 'text')} · {formatBytes(body.size)}
        </span>
        <span className="spacer" />
        {parsed.ok && (
          <button type="button" className="btn small" onClick={() => setRaw(!raw)}>
            {raw ? 'Tree' : 'Raw'}
          </button>
        )}
        {copyable && (
          <CopyButton className="btn small" label="Copy the body" text={() => body.text!}>
            Copy
          </CopyButton>
        )}
      </div>
      {body.truncated && <p className="callout">Truncated by the SDK; only the beginning was captured.</p>}
      {parsed.ok && !raw ? <JsonTree value={parsed.value} raw expandDepth={expandDepth} /> : <pre className="code">{body.text}</pre>}
    </div>
  );
}
