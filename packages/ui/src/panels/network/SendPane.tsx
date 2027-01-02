import { hasNoBody } from '@capybara-devtools/protocol';
import { useEffect, useRef, useState } from 'react';
import { requestOf, sendFromApp, sentBy, useResend, type SendForm } from '../../resend';
import type { NetworkEntry, SessionState } from '../../store';
import { showToast } from '../../toast';

/** A request to have the app send, started from one it made. */
export function SendPane({ session, form, onChange, onClose, onSent }: { session: SessionState; form: SendForm; onChange: (form: SendForm) => void; onClose: () => void; onSent: (id: string) => void }) {
  const { refused } = useResend(session);
  const [sending, setSending] = useState<{ id?: string } | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const checked = requestOf(form);
  const set = (part: Partial<SendForm>) => {
    setFailed(undefined);
    onChange({ ...form, ...part });
  };

  // The app answers before what it recorded of the request is in.
  const sentId = sending?.id;
  const arrived = sentId !== undefined && session.network.some((entry: NetworkEntry) => entry.id === sentId) ? sentId : undefined;
  const show = useRef(onSent);
  show.current = onSent;
  useEffect(() => {
    if (arrived !== undefined) show.current(arrived);
  }, [arrived]);

  const send = () => {
    if (!checked.ok || refused || sending) return;
    setSending({});
    setFailed(undefined);
    sendFromApp(session.meta.info.id, checked.request).then(
      ({ id, withheld }) => {
        if (withheld?.length) showToast(`Sent without ${withheld.join(', ')}: the app hides the value, and no longer has this request’s`);
        if (id !== undefined) return setSending({ id });
        showToast('Sent. The app does not record requests to this address');
        onClose();
      },
      (error: Error) => {
        setSending(undefined);
        setFailed(error.message);
      },
    );
  };
  const elsewhere = session.meta.info.platform === 'web' && originOf(form.url) !== undefined && originOf(form.url) !== originOf(session.meta.info.url ?? '');
  const bodiless = hasNoBody(form.method.trim().toUpperCase() || 'GET');
  const rows = (text: string, least: number, most: number) => Math.min(most, Math.max(least, text.split('\n').length));
  return (
    <form
      className="mock-form"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) send();
      }}
    >
      <div className="detail-head">
        <strong className="mocks-title">Send again</strong>
        <div className="pane-actions">
          <button type="button" className="btn small" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={!checked.ok || refused !== undefined || sending !== undefined} title={refused ?? 'Send it from the app (Ctrl or ⌘ + Enter)'}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
      <div className="detail-body">
        {form.notes.map((note) => (
          <p key={note} className="callout">
            {note}
          </p>
        ))}
        <div className="mock-fields">
          <input className="vm-input send-method" aria-label="Method" list="send-methods" value={form.method} placeholder="GET" spellCheck={false} onChange={(event) => set({ method: event.target.value })} />
          <datalist id="send-methods">
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((method) => (
              <option key={method} value={method} />
            ))}
          </datalist>
          <textarea
            className="editor-text send-url"
            aria-label="Address"
            rows={Math.min(5, Math.max(1, Math.ceil(form.url.length / 60)))}
            value={form.url}
            spellCheck={false}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (!event.metaKey && !event.ctrlKey) send();
            }}
            onChange={(event) => set({ url: event.target.value.replace(/\n/g, '') })}
          />
        </div>
        <label className="mock-area">
          Headers
          <textarea className="editor-text" rows={rows(form.headers, 2, 10)} value={form.headers} placeholder="accept: application/json" spellCheck={false} onChange={(event) => set({ headers: event.target.value })} />
        </label>
        {(!bodiless || form.body !== '') && (
          <label className="mock-area">
            {form.fields ? 'Form fields, one a line' : 'Body'}
            <textarea className="editor-text" rows={rows(form.body, 4, 22)} value={form.body} placeholder={form.fields ? 'name=value' : undefined} spellCheck={false} onChange={(event) => set({ body: event.target.value })} />
          </label>
        )}
        {elsewhere && (
          <label className="state-toggle">
            <input type="checkbox" checked={form.credentials} onChange={(event) => set({ credentials: event.target.checked })} />
            Send {originOf(form.url)}’s cookies too
          </label>
        )}
        <p className="note">
          {sentBy(session)} Mock rules apply to it as to any request.
          {/\[redacted\]/.test(form.headers) && ' The app puts the values it hides back itself.'}
        </p>
        {!checked.ok && (
          <p className="callout error" role="alert">
            {checked.error}
          </p>
        )}
        {failed !== undefined && (
          <p className="callout error" role="alert">
            {failed}
          </p>
        )}
      </div>
    </form>
  );
}

function originOf(url: string): string | undefined {
  return /^https?:\/\/[^/?#]+/i.exec(url.trim())?.[0].toLowerCase();
}
