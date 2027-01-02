import { matchesEverything, mockFileName, readMockFile, ruleEffect, ruleSummary, validateRule, writeMockFile, type MockDraft, type MockRule } from '@capybara-devtools/protocol';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { focusOnMount } from '../../listKeys';
import { changeMocks, draftOf, emptyForm, formOf, useMockFilter, useMocks, useSidePane, type MockForm, type MocksOfSession } from '../../mocks';
import type { SessionState } from '../../store';
import { showToast } from '../../toast';

/** The app's mock rules, or one being written, where a request's details are shown otherwise. */
export function MocksPane({ session, resize }: { session: SessionState; resize: ReactNode }) {
  const [view, setView] = useSidePane();
  const mocks = useMocks(session);
  if (view === null || (typeof view === 'object' && 'send' in view)) return null;
  return (
    <aside className="detail mocks" aria-label="Mocks">
      {resize}
      {view === 'list' ? (
        <MockList session={session} mocks={mocks} onEdit={(form) => setView({ form })} onClose={() => setView(null)} />
      ) : (
        <MockEditor session={session} mocks={mocks} form={view.form} onChange={(form) => setView({ form })} onDone={() => setView('list')} />
      )}
    </aside>
  );
}

function MockList({ session, mocks, onEdit, onClose }: { session: SessionState; mocks: MocksOfSession; onEdit: (form: MockForm) => void; onClose: () => void }) {
  const { book, allowed, supported, inChrome } = mocks;
  const hits = useMemo(() => {
    const counted = new Map<string, number>();
    for (const { mock } of session.network) if (mock && mock.action !== 'skipped') counted.set(mock.rule, (counted.get(mock.rule) ?? 0) + 1);
    return counted;
  }, [session.network]);
  const change = (op: Parameters<typeof changeMocks>[1]) => void changeMocks(session, op).catch(() => {});
  const refused = allowed ? undefined : 'Only the computer Capybara runs on can change mocks';
  return (
    <>
      <div className="detail-head">
        <strong className="mocks-title">Mocks</strong>
        {book.rules.length > 0 && (
          <label className="mock-switch" title={refused ?? 'Turns every rule off without forgetting which were on'}>
            <input type="checkbox" checked={!book.off} disabled={!allowed} onChange={(event) => change({ op: event.target.checked ? 'on' : 'off' })} />
            {book.off ? 'All off' : 'On'}
          </label>
        )}
        <div className="pane-actions">
          <button type="button" className="btn small" disabled={!allowed || !supported} title={refused} onClick={() => onEdit(emptyForm)}>
            New mock
          </button>
          <button type="button" className="btn small icon" onClick={onClose} aria-label="Close mocks">
            ✕
          </button>
        </div>
      </div>
      <div className="detail-body">
        {!supported && <Unsupported session={session} />}
        {book.rules.length === 0 ? (
          supported && (
            <div className="mocks-empty">
              <p>No mocks yet. A mock answers a request, changes its real answer, delays it, fails it or blocks it, for as long as Capybara runs.</p>
              <p>Open a request and press <strong>Mock</strong> to start from what it got, or write one with <strong>New mock</strong>.</p>
              <p>Mocks saved to a file come back with <strong>Open file…</strong></p>
            </div>
          )
        ) : (
          <ul className={`mock-list${book.off ? ' off' : ''}`}>
            {book.rules.map((rule) => (
              <MockRow
                key={rule.id}
                rule={rule}
                hits={hits.get(rule.id) ?? 0}
                refused={refused}
                onToggle={() => change({ op: rule.enabled ? 'disable' : 'enable', ruleId: rule.id })}
                onEdit={() => onEdit(formOf(rule, { ruleId: rule.id }))}
                onRemove={() => change({ op: 'remove', ruleId: rule.id })}
              />
            ))}
          </ul>
        )}
        {supported && (
          <p className="note mocks-note">
            {inChrome
              ? 'Applied by Chrome to everything the page loads, from its first request. What a service worker answers does not reach them.'
              : session.meta.info.platform === 'web'
                ? 'Applied by the SDK to fetch and XHR, from the page’s first request. Images, scripts, workers and what a service worker sends are not mocked: open the page through Chrome for those.'
                : 'Applied by the SDK to fetch and XHR once the app is connected, so a request made as it starts may go out first.'}{' '}
            The first rule that matches wins. They go when Capybara stops, unless you save them to a file.
          </p>
        )}
        {supported && <MockFiles session={session} rules={book.rules} refused={refused} onClear={() => change({ op: 'clear' })} />}
      </div>
    </>
  );
}

const many = (count: number) => (count === 1 ? '1 mock' : `${count} mocks`);

/** The rules to a file and back: to keep them, to commit them beside the app, or to go from one situation to another. */
function MockFiles({ session, rules, refused, onClear }: { session: SessionState; rules: MockRule[]; refused?: string; onClear: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [opened, setOpened] = useState<{ name: string; app?: string; rules: MockDraft[] } | undefined>();
  const [wrong, setWrong] = useState<string | undefined>();
  const { appName } = session.meta.info;

  const load = (file: { name: string; rules: MockDraft[] }, replace: boolean) =>
    changeMocks(session, { op: 'load', rules: file.rules, ...(replace && { replace: true as const }) }).then(
      () => {
        setOpened(undefined);
        showToast(`${many(file.rules.length)} from ${file.name}`);
      },
      () => {},
    );
  const open = async (file: File) => {
    setOpened(undefined);
    setWrong(undefined);
    const read = readMockFile(await file.text());
    if (!read.ok) return setWrong(`${file.name}: ${read.error}`);
    if (read.rules.length === 0) return setWrong(`${file.name} has no mocks in it`);
    const found = { name: file.name, rules: read.rules, ...(read.app && read.app !== appName && { app: read.app }) };
    if (rules.length === 0 && !found.app) await load(found, false);
    else setOpened(found);
  };
  return (
    <div className="mock-files">
      {wrong && (
        <p className="callout error" role="alert">
          {wrong}
        </p>
      )}
      {opened && (
        <div className="callout" role="status">
          <p>
            {opened.name} has {many(opened.rules.length)}
            {opened.app && `, saved from ${opened.app}`}.
          </p>
          <div className="pane-actions">
            {rules.length === 0 ? (
              <button type="button" className="btn small primary" onClick={() => void load(opened, false)}>
                Use here
              </button>
            ) : (
              <>
                <button type="button" className="btn small primary" onClick={() => void load(opened, true)}>
                  Replace {rules.length === 1 ? 'the one here' : `the ${rules.length} here`}
                </button>
                <button type="button" className="btn small" title="Added above these, so they win" onClick={() => void load(opened, false)}>
                  Add to them
                </button>
              </>
            )}
            <button type="button" className="btn small" onClick={() => setOpened(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="pane-actions">
        {rules.length > 0 && (
          <button type="button" className="btn small" title="As JSON, to keep, edit or commit beside the app" onClick={() => download(mockFileName(appName), writeMockFile(rules, appName))}>
            Save to file
          </button>
        )}
        <button type="button" className="btn small" disabled={refused !== undefined} title={refused ?? 'Mocks saved to a file before'} onClick={() => input.current?.click()}>
          Open file…
        </button>
        {rules.length > 1 && refused === undefined && (
          <button type="button" className="btn small danger" onClick={onClear}>
            Remove all
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label="File of mocks"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // The same file, edited since, can be opened again.
            event.target.value = '';
            if (file) void open(file);
          }}
        />
      </div>
    </div>
  );
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function MockRow({ rule, hits, refused, onToggle, onEdit, onRemove }: { rule: MockRule; hits: number; refused?: string; onToggle: () => void; onEdit: () => void; onRemove: () => void }) {
  const [filter, setFilter] = useMockFilter();
  const filtered = filter !== null && filter !== 'all' && filter.rule === rule.id;
  const name = ruleSummary(rule);
  const left = rule.times === undefined ? undefined : Math.max(0, rule.times - (rule.used ?? 0));
  return (
    <li className={`mock-rule${rule.enabled ? '' : ' disabled'}`}>
      <input type="checkbox" checked={rule.enabled} disabled={refused !== undefined} title={refused} aria-label={name} onChange={onToggle} />
      <div className="mock-what">
        <div className="mock-line" title={rule.note ?? name}>
          {rule.match.method && <span className="mock-method">{rule.match.method.join(', ')}</span>}
          <span className="mock-url">{rule.match.url}</span>
          <span className={`mock-effect is-${rule.action}`}>{ruleEffect(rule)}</span>
        </div>
        <div className="mock-about">
          {KINDS.find(({ kind }) => kind === rule.match.kind)?.about}
          {left !== undefined && ` · ${left === 0 ? 'used up' : left === 1 ? 'for 1 more request' : `for ${left} more requests`}`}
          {rule.by === 'mcp' && ' · set by an assistant'}
          {hits > 0 && (
            <>
              {' · '}
              <button type="button" className="link-button" aria-pressed={filtered} title={filtered ? 'Show every request again' : 'Show only these requests'} onClick={() => setFilter(filtered ? null : { rule: rule.id, label: name })}>
                {hits === 1 ? '1 request' : `${hits} requests`}
              </button>
            </>
          )}
        </div>
        {rule.note && <div className="mock-about">{rule.note}</div>}
      </div>
      <div className="pane-actions">
        <button type="button" className="btn small" disabled={refused !== undefined} title={refused} aria-label={`Edit ${name}`} onClick={onEdit}>
          Edit
        </button>
        <button type="button" className="btn small icon" disabled={refused !== undefined} title={refused ?? 'Remove'} aria-label={`Remove ${name}`} onClick={onRemove}>
          ✕
        </button>
      </div>
    </li>
  );
}

function Unsupported({ session }: { session: SessionState }) {
  const { info } = session.meta;
  return (
    <p className="callout">
      {info.platform !== 'web'
        ? 'Mocking needs the React Native SDK, @capybara-devtools/react-native 0.12 or newer: what Capybara reads through Metro cannot answer a request.'
        : 'Mocking needs @capybara-devtools/web 0.12 or newer, or the page opened through Chrome.'}
    </p>
  );
}

const KINDS: Array<{ kind: MockForm['kind']; label: string; about: string }> = [
  { kind: 'exact', label: 'is', about: 'this address' },
  { kind: 'contains', label: 'contains', about: 'addresses with this in them' },
  { kind: 'glob', label: 'matches', about: 'addresses like this' },
];

/** What of a request's address the one typed is held against. */
function hintOf({ kind, url }: MockForm): string {
  if (kind === 'contains') return 'Any part of the address, its origin and query included.';
  const query = url.includes('?') ? '' : ', whatever its query';
  const where = url.trim() === '' ? 'A path such as /api/cart is for any origin' : url.trim().startsWith('/') ? 'This path, of any origin' : 'This whole address';
  return `${where}${query}.${kind === 'glob' ? ' * stands for any characters, as in /api/*/items.' : ''}`;
}

const ACTIONS: Array<{ action: MockForm['action']; label: string; about: string }> = [
  { action: 'respond', label: 'Answer', about: 'The app gets this answer; the request never leaves.' },
  { action: 'modify', label: 'Change', about: 'The request goes to the server, and the app gets its answer with what you fill in here changed.' },
  { action: 'delay', label: 'Delay', about: 'The request waits, then goes to the server.' },
  { action: 'fail', label: 'Fail', about: 'The app gets a network error, as when the server cannot be reached.' },
  { action: 'block', label: 'Block', about: 'The request is refused at once, as a browser’s own blocking does.' },
];

function MockEditor({ session, mocks, form, onChange, onDone }: { session: SessionState; mocks: MocksOfSession; form: MockForm; onChange: (form: MockForm) => void; onDone: () => void }) {
  const before = mocks.book.rules.find((rule) => rule.id === form.ruleId);
  const draft = draftOf(form, before);
  const checked = validateRule(draft);
  const answers = form.action === 'respond' || form.action === 'modify';
  const set = (part: Partial<MockForm>) => onChange({ ...form, ...part });
  const save = () => {
    if (!checked.ok) return;
    changeMocks(session, { op: 'set', rule: draft }).then(onDone, () => {});
  };
  const cookie = Object.keys(draft.headers ?? {}).some((name) => name.toLowerCase() === 'set-cookie');
  const warnings = [
    form.url.trim() && matchesEverything({ kind: form.kind, url: form.url.trim() }) && 'This is for every request the app makes.',
    cookie && (mocks.inChrome ? 'Chrome stores this cookie as a real one, in Capybara’s own profile.' : 'A page cannot be given a cookie this way: the browser drops Set-Cookie here.'),
  ].filter((text): text is string => Boolean(text));
  return (
    <form
      className="mock-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save();
      }}
    >
      <div className="detail-head">
        <strong className="mocks-title">{form.ruleId ? 'Edit mock' : 'New mock'}</strong>
        <div className="pane-actions">
          <button type="button" className="btn small" onClick={onDone}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={!checked.ok}>
            Save
          </button>
        </div>
      </div>
      <div className="detail-body">
        {form.note && <p className="callout">{form.note}</p>}
        <fieldset>
          <legend>When the address</legend>
          <div className="mock-fields">
            <select className="pf-select" aria-label="How the address is matched" value={form.kind} onChange={(event) => set({ kind: event.target.value as MockForm['kind'] })}>
              {KINDS.map(({ kind, label }) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
            <input className="vm-input mock-wide" aria-label="Address" value={form.url} placeholder="/api/cart" spellCheck={false} ref={form.url ? undefined : focusOnMount} onChange={(event) => set({ url: event.target.value })} />
          </div>
          <p className="note">{hintOf(form)}</p>
          <label className="mock-field">
            Method
            <input className="vm-input" list="mock-methods" value={form.method} placeholder="Any" spellCheck={false} onChange={(event) => set({ method: event.target.value })} />
          </label>
          <datalist id="mock-methods">
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => (
              <option key={method} value={method} />
            ))}
          </datalist>
        </fieldset>
        <fieldset>
          <legend>Then</legend>
          <div className="chips">
            {ACTIONS.map(({ action, label }) => (
              <button key={action} type="button" className="chip" aria-pressed={form.action === action} onClick={() => set({ action })}>
                {label}
              </button>
            ))}
          </div>
          <p className="note">{ACTIONS.find(({ action }) => action === form.action)!.about}</p>
          {answers && (
            <>
              <label className="mock-field">
                Status
                <input className="vm-input mock-number" inputMode="numeric" value={form.status} placeholder={form.action === 'modify' ? 'As it is' : '200'} onChange={(event) => set({ status: event.target.value })} />
              </label>
              <label className="mock-area">
                Headers
                <textarea className="editor-text" rows={Math.min(6, Math.max(2, form.headers.split('\n').length))} value={form.headers} placeholder="content-type: application/json" spellCheck={false} onChange={(event) => set({ headers: event.target.value })} />
              </label>
              <label className="mock-area">
                Body
                <textarea className="editor-text" rows={Math.min(18, Math.max(5, form.body.split('\n').length))} value={form.body} placeholder={form.action === 'modify' ? 'As the server sends it' : '{"items": []}'} spellCheck={false} onChange={(event) => set({ body: event.target.value })} />
              </label>
            </>
          )}
          <label className="mock-field">
            {form.action === 'delay' ? 'Wait' : 'After'}
            <input className="vm-input mock-number" inputMode="numeric" value={form.delay} placeholder={form.action === 'delay' ? '2000' : '0'} onChange={(event) => set({ delay: event.target.value })} />
            ms
          </label>
          <label className="mock-field">
            For
            <input className="vm-input mock-number" inputMode="numeric" value={form.times} placeholder="all" onChange={(event) => set({ times: event.target.value })} />
            {form.times.trim() === '1' ? 'request, then it turns itself off' : 'requests'}
          </label>
        </fieldset>
        {warnings.map((text) => (
          <p key={text} className="callout">
            {text}
          </p>
        ))}
        {!checked.ok && form.url.trim() !== '' && (
          <p className="callout error" role="alert">
            {checked.error}
          </p>
        )}
      </div>
    </form>
  );
}
