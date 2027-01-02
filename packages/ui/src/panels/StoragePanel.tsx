import {
  FLUTTER_VM_SDK,
  isPubPackage,
  mergeAdapters,
  METRO_SDK,
  preview,
  type StorageAdapterInfo,
  type StorageEntries,
  type StorageEntry,
  type StorageField,
} from '@capybara-devtools/protocol';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { EmptyPanel } from '../components/EmptyMessage';
import { ColumnHandle, ResizeHandle, useColumnWidth, usePaneWidth } from '../components/ResizeHandle';
import { SearchInput } from '../components/SearchInput';
import { ValueEditor } from '../components/ValueEditor';
import { adapterCommand, command, storageCommand } from '../connection';
import { formatBytes, makeMatcher, parseJson } from '../format';
import { ofSession, useKept } from '../keep';
import { focusOnMount, useListKeys } from '../listKeys';
import type { SessionState } from '../store';

const NONE: ReadonlySet<string> = new Set();

export function StoragePanel({ session }: { session: SessionState }) {
  return <StorageBrowser key={session.meta.info.id} session={session} />;
}

function StorageBrowser({ session }: { session: SessionState }) {
  const sessionId = session.meta.info.id;
  const viaMetro = session.meta.info.sdk.name === METRO_SDK;
  const connected = session.meta.connected;
  // Capybara's Chrome reads beside the page's SDK what it cannot, as HttpOnly cookies.
  const beside = session.meta.info.plugins?.includes('browser') === true;
  const [adapters, setAdapters] = useState<StorageAdapterInfo[] | null>(null);
  const kept = ofSession(sessionId, 'storage');
  const [chosenId, setAdapterId] = useKept<string | null>(`${kept}:adapter`, null);
  // Which store is read is known once the app listed them: some are Chrome's to read, not the SDK's.
  const adapterId = adapters ? chosenId : null;
  const [listing, setListing] = useState<StorageEntries | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useKept(`${kept}:query`, '');
  const [selectedKey, setSelectedKey] = useKept<string | null>(`${kept}:selected`, null);
  const [adding, setAdding] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [scanToken, setScanToken] = useState(0);
  const [collapsed, setCollapsed] = useKept<ReadonlySet<string>>(`${kept}:collapsed`, NONE);
  const [poll, setPoll] = useState(0);
  const layoutRef = useRef<HTMLDivElement>(null);
  const pane = usePaneWidth('capybara:pane:storage', 40);
  const nav = useColumnWidth('capybara:column:storage-stores');
  const keyColumn = useColumnWidth('capybara:column:storage-key');
  const navRef = useRef<HTMLDivElement>(null);
  const entriesRef = useRef<HTMLDivElement>(null);
  const keyRef = useRef<HTMLSpanElement>(null);
  const requestRef = useRef(0);
  const shownRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const seenRef = useRef<{ adapterId: string | null; reloadToken: number }>({ adapterId: null, reloadToken: 0 });
  const adapter = adapters?.find((a) => a.id === adapterId);
  const adaptersRef = useRef(adapters);
  adaptersRef.current = adapters;
  const columns = adapter?.columns?.length ? adapter.columns : undefined;
  const valueColumn = adapter?.valueColumn === true;
  const version = adapterId ? (session.storageVersions[adapterId] ?? 0) : 0;

  useEffect(() => {
    setAdapters(null);
    setListing(null);
    setError(null);
    if (!connected) return;
    let cancelled = false;
    Promise.all([storageCommand(sessionId, 'list', undefined), beside ? command<StorageAdapterInfo[]>(sessionId, 'browser', 'list').catch(() => []) : []]).then(
      ([app, chrome]) => {
        const list = mergeAdapters(app, chrome);
        if (cancelled) return;
        setAdapters(list);
        setAdapterId((current) => (current && list.some((a) => a.id === current) ? current : (list[0]?.id ?? null)));
      },
      (reason: Error) => {
        if (!cancelled) setError(reason.message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, connected, scanToken, beside, setAdapterId]);

  useEffect(() => {
    const seen = seenRef.current;
    const active = connected ? adapterId : null;
    seenRef.current = { adapterId: active, reloadToken };
    const load = (adapter: string, quiet: boolean) => {
      const request = ++requestRef.current;
      if (!quiet) setLoading(true);
      const settle = (show: () => void) => {
        // Newer than what is shown, if not the newest: replies slower than the writes still show up.
        if (request > shownRef.current) {
          shownRef.current = request;
          show();
        }
        if (request === requestRef.current) setLoading(false);
      };
      adapterCommand(sessionId, adaptersRef.current?.find((a) => a.id === adapter), 'entries', { adapter }).then(
        (result) =>
          settle(() => {
            setListing(result);
            setError(null);
          }),
        (reason: Error) => settle(() => setError(reason.message)),
      );
    };
    if (active !== seen.adapterId) {
      // Replies on their way belong to the adapter shown before.
      shownRef.current = requestRef.current;
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (active) load(active, false);
      else setLoading(false);
    } else if (active && reloadToken !== seen.reloadToken) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      load(active, false);
    } else if (active && timerRef.current === undefined) {
      // Persisted stores can write many times a second. The timer is not reset by later writes, so a store written
      // all the time is still read every 250 ms.
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        load(active, true);
      }, 250);
    }
  }, [sessionId, connected, adapterId, version, reloadToken, poll]);

  // What changes unseen, as cookies a page's scripts write, is read again while shown.
  const refresh = connected ? adapter?.refresh : undefined;
  useEffect(() => {
    if (!refresh) return;
    const timer = window.setInterval(() => setPoll((n) => n + 1), refresh);
    return () => window.clearInterval(timer);
  }, [refresh, adapterId]);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    },
    [],
  );

  const matcher = useMemo(() => makeMatcher(query), [query]);
  const visible = useMemo(
    () => (listing?.entries ?? []).filter((entry) => !matcher || matcher.test(`${entry.keyLabel ?? entry.key}\n${shownValue(entry)}`)),
    [listing, matcher],
  );
  const sections = useMemo(() => groupAdapters(adapters ?? []), [adapters]);
  const selectedEntry = listing?.entries.find((entry) => entry.key === selectedKey);
  const entryBodyRef = useRef<HTMLDivElement>(null);
  const entryKeys = useMemo(() => visible.map((entry) => entry.key), [visible]);
  const onEntryKey = useListKeys({
    listRef: entryBodyRef,
    keys: entryKeys,
    onMove: (key) => {
      setSelectedKey(key);
      setAdding(false);
    },
  });
  // The one row in the tab order: the selected one, else the first.
  const tabbableKey = selectedKey !== null && entryKeys.includes(selectedKey) ? selectedKey : entryKeys[0];

  const reload = () => setReloadToken((n) => n + 1);
  const loadMore = () => {
    if (!adapterId || !listing?.next) return;
    const shown = listing;
    adapterCommand(sessionId, adapter, 'entries', { adapter: adapterId, after: listing.next }).then(
      // Only onto the page it follows: a refresh may have come back since.
      (page) => setListing((current) => (current === shown ? { ...page, entries: [...shown.entries, ...page.entries] } : current)),
      (reason: Error) => setError(reason.message),
    );
  };
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    try {
      await action();
      reload();
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    }
  };

  if (!connected) {
    return (
      <EmptyPanel title="The app is offline">
        <p>Storage is read live from the app. Reconnect it to browse and edit values.</p>
      </EmptyPanel>
    );
  }

  if (adapters && adapters.length === 0) {
    if (viaMetro) {
      return (
        <EmptyPanel title="No storage found yet">
          <p>Open the app screen that uses AsyncStorage or MMKV, then scan again.</p>
          <p>MMKV v2/v3: use the store again after connecting. MMKV v4: new instances can be detected after connecting; existing private instances may remain unavailable.</p>
          <button type="button" className="btn" onClick={() => setScanToken((n) => n + 1)}>Find stores</button>
        </EmptyPanel>
      );
    }
    if (session.meta.info.sdk.name === FLUTTER_VM_SDK) {
      return (
        <EmptyPanel title="Storage needs the Capybara package for Flutter">
          <p>
            Through the Dart VM service, Capybara reads the app's logs, Flutter errors and HTTP requests. Reading and editing
            SharedPreferences, secure storage and Hive needs the package for Flutter:
          </p>
          <pre className="code left">flutter pub add capybara_devtools</pre>
        </EmptyPanel>
      );
    }
    if (isPubPackage(session.meta.info.sdk.name)) {
      return (
        <EmptyPanel title="No storage added">
          <p>Add the stores the app opens:</p>
          <pre className="code left">{`Capybara.addStorage(CapybaraSharedPreferences.legacy(prefs));
Capybara.addStorage(CapybaraSecureStorage(secureStorage));
Capybara.addStorage(CapybaraHiveBox(box));`}</pre>
        </EmptyPanel>
      );
    }
    if (session.meta.info.platform === 'web') {
      return (
        <EmptyPanel title="No storage found">
          <p>The page's localStorage, sessionStorage and cookies show here once the SDK reads them.</p>
        </EmptyPanel>
      );
    }
    return (
      <EmptyPanel title="No storage configured">
        <p>Pass the storages your app uses to init():</p>
        <pre className="code left">{`import AsyncStorage from '@react-native-async-storage/async-storage';
import { asyncStorage, mmkvStorage } from '@capybara-devtools/react-native';

init({ storage: [asyncStorage(AsyncStorage), mmkvStorage(storage)] });`}</pre>
      </EmptyPanel>
    );
  }

  return (
    <section className="panel">
      <div className="toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder="Filter keys and values" invalid={matcher?.invalid} />
        <span className="spacer" />
        {viaMetro && (
          <>
            <span className="tag" title="Read through Metro: Refresh shows what the app wrote since">
              {adapter?.readOnly === false ? 'Via Metro' : 'Read-only via Metro'}
            </span>
            <button type="button" className="btn" onClick={() => setScanToken((n) => n + 1)}>Find stores</button>
          </>
        )}
        {listing && (
          <span className="note">
            {listing.total > listing.entries.length
              ? `${listing.entries.length} of ${listing.total} keys`
              : `${listing.total} ${listing.total === 1 ? 'key' : 'keys'}`}
          </span>
        )}
        <button type="button" className="btn" onClick={reload} disabled={!adapterId}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        {adapter && !adapter.readOnly && adapter.canAdd !== false && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setAdding(true);
              setSelectedKey(null);
            }}
          >
            Add key
          </button>
        )}
        {adapter?.canClear && (
          <button
            type="button"
            className="btn danger"
            disabled={!listing || listing.total === 0}
            onClick={() => {
              if (window.confirm(`Remove every key in ${adapter.label}?`)) {
                void run(() => adapterCommand(sessionId, adapter, 'clear', { adapter: adapter.id }));
              }
            }}
          >
            Clear all
          </button>
        )}
        {adapter?.drop && (
          <button
            type="button"
            className="btn danger"
            onClick={() => {
              if (window.confirm(adapter.drop!.warning)) {
                void run(() => adapterCommand(sessionId, adapter, 'drop', { adapter: adapter.id })).then((done) => {
                  if (done) setScanToken((n) => n + 1);
                });
              }
            }}
          >
            {adapter.drop.label}
          </button>
        )}
      </div>
      {error && <div className="callout error inline">{error}</div>}

      <div
        ref={layoutRef}
        className="storage"
        style={{ '--pane-width': `${pane.width}%`, ...(nav.width && { '--nav-width': `${nav.width}px` }) } as CSSProperties}
      >
        <div ref={navRef} className="nav-column">
          <nav className="adapters">
            {sections.map((section) => {
              const item = (a: StorageAdapterInfo) => (
                <button
                  key={a.id}
                  type="button"
                  className={section.group === undefined ? 'adapter' : 'adapter grouped'}
                  aria-current={a.id === adapterId ? 'true' : undefined}
                  onClick={() => {
                    setAdapterId(a.id);
                    setSelectedKey(null);
                    setAdding(false);
                  }}
                >
                  <span>{a.label}</span>
                  {a.readOnly && !a.removable && <span className="tag">read-only</span>}
                  {a.secret && (
                    <span className="tag" title="Every value is a secret: capybara mcp hides them">
                      secret
                    </span>
                  )}
                </button>
              );
              if (section.group === undefined) return section.adapters.map(item);
              const group = section.group;
              const open = !collapsed.has(group);
              return (
                <div key={`group:${group}`} className="adapter-group">
                  <button
                    type="button"
                    className="adapter-group-head"
                    aria-expanded={open}
                    onClick={() =>
                      setCollapsed((current) => {
                        const next = new Set(current);
                        if (open) next.add(group);
                        else next.delete(group);
                        return next;
                      })
                    }
                  >
                    <span className={`caret${open ? ' open' : ''}`} />
                    <span title={group}>{group}</span>
                  </button>
                  {open && section.adapters.map(item)}
                </div>
              );
            })}
            {adapter?.note && <p className="adapter-note">{adapter.note}</p>}
          </nav>
          <ColumnHandle
            target={navRef}
            edge="end"
            min={140}
            // The keys keep 240px and the value pane 320px.
            max={() => Math.min(400, (layoutRef.current?.clientWidth ?? 0) - 560)}
            onChange={nav.setWidth}
            onCommit={nav.save}
            onReset={nav.reset}
            value={nav.width}
            label="Resize the list of stores"
          />
        </div>

        <div
          ref={entriesRef}
          className="entries"
          style={
            keyColumn.width || columns
              ? ({
                  ...(keyColumn.width && { '--key-width': `${keyColumn.width}px` }),
                  // A store's own columns take the place of the value's preview, unless it shows both, as cookies do.
                  ...(columns && {
                    '--entry-columns': valueColumn
                      ? `var(--key-width, minmax(90px, 1fr)) minmax(0, 1fr) repeat(${columns.length}, minmax(0, 0.9fr)) 56px`
                      : `var(--key-width, minmax(140px, 1.6fr)) repeat(${columns.length}, minmax(0, 0.6fr)) 64px`,
                  }),
                } as CSSProperties)
              : undefined
          }
        >
          <div className="entry-head">
            <span ref={keyRef} className="resizable-column">
              Key
              <ColumnHandle
                target={keyRef}
                edge="end"
                inset={5}
                min={90}
                // The size column, the gaps and a value of 120px stay.
                max={() => (entriesRef.current?.clientWidth ?? 0) - 228}
                onChange={keyColumn.setWidth}
                onCommit={keyColumn.save}
                onReset={keyColumn.reset}
                value={keyColumn.width}
                label="Resize the key and value columns"
              />
            </span>
            {(!columns || valueColumn) && <span>Value</span>}
            {columns?.map((column) => <span key={column.id}>{column.label}</span>)}
            <span className="num">Size</span>
          </div>
          <div className="entry-body" ref={entryBodyRef} role="listbox" aria-label="Keys">
            {visible.map((entry, index) => (
              <div
                key={entry.key}
                role="option"
                aria-selected={entry.key === selectedKey}
                tabIndex={entry.key === tabbableKey ? 0 : -1}
                data-row={entry.key}
                className={`entry-row${entry.key === selectedKey ? ' selected' : ''}`}
                onClick={() => {
                  setSelectedKey(entry.key);
                  setAdding(false);
                }}
                onKeyDown={(event) => onEntryKey(event, index)}
              >
                <span className="entry-key" title={entry.keyLabel ?? entry.key}>
                  {entry.keyLabel ?? entry.key}
                </span>
                {(!columns || valueColumn) && <span className="entry-value">{shownValue(entry)}</span>}
                {columns?.map((column) => (
                  <span key={column.id} className="entry-value">
                    {String(entry.meta?.[column.id] ?? '')}
                  </span>
                ))}
                <span className="num muted">{formatBytes(entry.size)}</span>
              </div>
            ))}
            {listing?.next && (
              <button type="button" className="btn load-more" onClick={loadMore}>
                Load more
              </button>
            )}
            {listing && visible.length === 0 && (
              <div className="empty small">{listing.total === 0 ? 'This storage is empty.' : 'No keys match the filter.'}</div>
            )}
          </div>
        </div>

        <div className="editor-pane">
          <ResizeHandle
            container={layoutRef}
            width={pane.width}
            min={25}
            max={65}
            onChange={pane.setWidth}
            onCommit={pane.save}
            onReset={pane.reset}
            label="Resize the value pane"
          />
          {adding && adapter ? (
            <NewEntry
              onCancel={() => setAdding(false)}
              onSave={async (key, value) => {
                if (await run(() => adapterCommand(sessionId, adapter, 'set', { adapter: adapter.id, key, value }))) {
                  setAdding(false);
                  setSelectedKey(key);
                }
              }}
            />
          ) : selectedEntry && adapter ? (
            <StorageValue
              key={`${adapter.id}:${selectedEntry.key}`}
              sessionId={sessionId}
              adapter={adapter}
              entry={selectedEntry}
              onChanged={(key) => {
                if (key) setSelectedKey(key);
                reload();
              }}
              onRemoved={() => {
                setSelectedKey(null);
                reload();
              }}
            />
          ) : (
            <div className="empty small">Select a key to view or edit its value.</div>
          )}
        </div>
      </div>
    </section>
  );
}

/** A key's value, read in full where the listing has only part of it, and what the store lets the viewer do with it. */
function StorageValue({
  sessionId,
  adapter,
  entry,
  onChanged,
  onRemoved,
}: {
  sessionId: string;
  adapter: StorageAdapterInfo;
  entry: StorageEntry;
  /** `key`: the entry's new key, when the change gave it another. */
  onChanged: (key?: string) => void;
  onRemoved: () => void;
}) {
  const [full, setFull] = useState<StorageEntry>(entry);

  // The listing carries a preview of long values, and a paged store less than all of each.
  useEffect(() => {
    setFull(entry);
    if (!entry.truncated && !adapter.paged) return;
    let cancelled = false;
    adapterCommand(sessionId, adapter, 'get', { adapter: adapter.id, key: entry.key }).then(
      (value) => {
        if (!cancelled && value) setFull(value);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, adapter, entry]);

  const label = entry.keyLabel ?? entry.key;
  const editable = !adapter.readOnly && !full.readOnly;
  const removable = !adapter.readOnly || adapter.removable === true;
  return (
    <ValueEditor
      title={label}
      size={full.size}
      value={full.value}
      serialized={full.serialized}
      truncated={full.truncated}
      note={!adapter.readOnly && !editable ? 'It holds what JSON would change, as a Date, a Map or binary data: shown, not edited.' : undefined}
      onSave={
        editable
          ? async (value) => {
              const result = await adapterCommand(sessionId, adapter, 'set', { adapter: adapter.id, key: entry.key, value });
              onChanged(result?.key);
            }
          : undefined
      }
      onRemove={
        removable
          ? async () => {
              await adapterCommand(sessionId, adapter, 'remove', { adapter: adapter.id, key: entry.key });
              onRemoved();
            }
          : undefined
      }
      removeLabel={adapter.removeAction?.label}
      removeConfirm={adapter.removeAction ? `${adapter.removeAction.label} ${label}? ${adapter.removeAction.warning}` : `Remove "${label}" from ${adapter.label}?`}
    >
      {adapter.fields?.length ? (
        <EntryFields
          key={full.key}
          fields={adapter.fields}
          meta={full.meta ?? {}}
          editable={editable && !full.truncated}
          onApply={async (meta) => {
            if (!window.confirm(`Change the attributes of ${label}? A cookie the app relies on, set wrong, can sign it out.`)) return;
            const result = await adapterCommand(sessionId, adapter, 'set', { adapter: adapter.id, key: entry.key, value: full.value ?? '', meta });
            onChanged(result?.key);
          }}
        />
      ) : null}
    </ValueEditor>
  );
}

/** The attributes of an entry a store lets a viewer set beside its value, as a cookie's Domain, HttpOnly or SameSite. */
function EntryFields({
  fields,
  meta,
  editable,
  onApply,
}: {
  fields: StorageField[];
  meta: Record<string, string | number | boolean>;
  editable: boolean;
  onApply: (meta: Record<string, string | boolean>) => Promise<void>;
}) {
  const initial = useMemo(
    () => Object.fromEntries(fields.map((field) => [field.id, field.type === 'boolean' ? meta[field.id] === true : String(meta[field.id] ?? '')])) as Record<string, string | boolean>,
    [fields, meta],
  );
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = fields.some((field) => draft[field.id] !== initial[field.id]);
  const set = (id: string, value: string | boolean) => setDraft((current) => ({ ...current, [id]: value }));
  const apply = async () => {
    setBusy(true);
    try {
      await onApply(Object.fromEntries(fields.filter((field) => !field.readOnly && draft[field.id] !== initial[field.id]).map((field) => [field.id, draft[field.id]!])));
      setError(null);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="section entry-fields">
      <h3>Attributes</h3>
      <dl className="kv">
        {fields.map((field) => {
          const value = draft[field.id];
          const id = `field-${field.id}`;
          const control =
            !editable || field.readOnly ? (
              <span className={value === '' ? 'muted' : undefined}>{field.type === 'boolean' ? (value ? 'Yes' : 'No') : value || 'None'}</span>
            ) : field.type === 'boolean' ? (
              <label className="field-check" htmlFor={id}>
                <input id={id} type="checkbox" checked={value === true} onChange={(event) => set(field.id, event.target.checked)} />
                {field.hint}
              </label>
            ) : field.type === 'choice' ? (
              <select id={id} className="field-input" value={String(value)} onChange={(event) => set(field.id, event.target.value)}>
                {(field.choices ?? []).map((choice) => (
                  <option key={choice} value={choice}>
                    {choice || '(not set)'}
                  </option>
                ))}
              </select>
            ) : (
              <input id={id} className="field-input" value={String(value)} placeholder={field.hint} title={field.hint} spellCheck={false} onChange={(event) => set(field.id, event.target.value)} />
            );
          return (
            <div key={field.id} className="kv-row">
              <dt>
                <label htmlFor={id}>{field.label}</label>
              </dt>
              <dd>{control}</dd>
            </div>
          );
        })}
      </dl>
      {error && <p className="callout error">{error}</p>}
      {editable && changed && (
        <div className="editor-actions">
          <button type="button" className="btn" onClick={() => setDraft(initial)} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={apply} disabled={busy}>
            Apply
          </button>
        </div>
      )}
    </div>
  );
}

function NewEntry({ onSave, onCancel }: { onSave: (key: string, value: string) => void; onCancel: () => void }) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  return (
    <div className="editor">
      <div className="editor-head">
        <strong>New key</strong>
      </div>
      <input
        className="search full"
        placeholder="Key"
        value={key}
        onChange={(event) => setKey(event.target.value)}
        spellCheck={false}
        ref={focusOnMount}
      />
      <textarea
        className="editor-text"
        placeholder="Value"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        spellCheck={false}
      />
      <div className="editor-actions">
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={!key} onClick={() => onSave(key, value)}>
          Save
        </button>
      </div>
    </div>
  );
}

/** A value as a listing shows it: a serialized one by what it holds, as a logged value is. */
function shownValue(entry: StorageEntry): string {
  if (entry.value === null) return 'null';
  if (!entry.serialized) return entry.value;
  const parsed = parseJson(entry.value);
  return parsed.ok ? preview(parsed.value) : entry.value;
}

/** The stores in their order, those of one group together under its heading where the first of them comes. */
function groupAdapters(adapters: readonly StorageAdapterInfo[]): Array<{ group?: string; adapters: StorageAdapterInfo[] }> {
  const sections: Array<{ group?: string; adapters: StorageAdapterInfo[] }> = [];
  const byGroup = new Map<string, StorageAdapterInfo[]>();
  for (const adapter of adapters) {
    if (adapter.group === undefined) {
      const last = sections[sections.length - 1];
      if (last && last.group === undefined) last.adapters.push(adapter);
      else sections.push({ adapters: [adapter] });
      continue;
    }
    const members = byGroup.get(adapter.group);
    if (members) members.push(adapter);
    else {
      const list = [adapter];
      byGroup.set(adapter.group, list);
      sections.push({ group: adapter.group, adapters: list });
    }
  }
  return sections;
}
