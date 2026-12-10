import { inspectCaches, inspectIndexedDb, inspectServiceWorkers, serialize, type IdbDatabaseInfo, type IdbStoreInfo } from '@capybara-devtools/core';
import {
  MAX_BODY_SIZE,
  MAX_STORAGE_KEYS,
  MAX_STORAGE_PAGE,
  STORAGE_PAGE_SIZE,
  STORAGE_PREVIEW_LENGTH,
  STORAGE_VALUE_LENGTH,
  type EventKind,
  type EventPayloads,
  type StorageAdapterInfo,
  type StorageEntries,
  type StorageEntry,
  type StorageField,
  type StorageOp,
} from '@capybara-devtools/protocol';
import { debug } from './debug.js';

const LIMITS = { preview: STORAGE_PREVIEW_LENGTH, value: STORAGE_VALUE_LENGTH, body: MAX_BODY_SIZE };
/** A listing shows enough of a record to tell it; one read on its own all of it, as the SDK reads them. */
const PREVIEW = { maxDepth: 3, maxKeys: 20, maxItems: 20, maxString: 200, maxNodes: 60 };
/**
 * The readers of phase 13 and the SDK's serializer, self-contained: their source runs in the page as it is. Named here,
 * not by `Function.name`, which a bundler may change.
 */
const READERS = Object.entries({ inspectIndexedDb, inspectCaches, inspectServiceWorkers, serialize })
  .map(([name, reader]) => `const ${name} = ${reader.toString()};`)
  .join('\n');
/** Changes to one store are told once in this long: IndexedDB reports each put of a transaction (spike 15). */
const CHANGE_MS = 250;
/** Cookies a page's scripts write are told of nowhere; a viewer showing them reads them again this often. */
const COOKIES_REFRESH_MS = 2_000;
const LOCAL_ONLY = 'Only the computer Capybara runs on can change cookies';

export interface StorageHost {
  /** Calls on the page's target. */
  call<T>(method: string, params: object): Promise<T>;
  /** The page's main frame. */
  frameId: string;
  pageUrl(): string;
  /** The page runs the SDK, which reads its other stores: the bridge reads its cookies only. */
  cookiesOnly: boolean;
  emit<K extends EventKind>(kind: K, payload: EventPayloads[K]): void;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size?: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite?: string;
  priority?: string;
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor?: boolean } | string;
}

const COOKIE_FIELDS: StorageField[] = [
  { id: 'domain', label: 'Domain', type: 'text' },
  { id: 'path', label: 'Path', type: 'text' },
  { id: 'expires', label: 'Expires', type: 'text', hint: 'Empty: when the browser closes' },
  { id: 'httpOnly', label: 'HttpOnly', type: 'boolean', hint: "The page's scripts cannot read it" },
  { id: 'secure', label: 'Secure', type: 'boolean', hint: 'Sent over https only' },
  { id: 'sameSite', label: 'SameSite', type: 'choice', choices: ['', 'Strict', 'Lax', 'None'] },
  { id: 'partition', label: 'Partition', type: 'text', readOnly: true },
];

const COOKIES: StorageAdapterInfo = {
  id: 'cookies',
  label: 'Cookies',
  readOnly: false,
  canClear: true,
  note: 'Cookies through Chrome: HttpOnly ones too, each with its attributes. Clear all removes the cookies of this page only.',
  valueColumn: true,
  columns: [
    { id: 'domain', label: 'Domain' },
    { id: 'expiresIn', label: 'Expires' },
    { id: 'flags', label: 'Flags' },
  ],
  fields: COOKIE_FIELDS,
  refresh: COOKIES_REFRESH_MS,
};

/**
 * The stores of a page read through Chrome, answering the Storage tab's commands as the SDK does: its cookies through
 * the DevTools protocol, HttpOnly ones included, and, for a page without the SDK, its Local and Session Storage,
 * IndexedDB, Cache Storage and service workers through the SDK's readers, run in an isolated world of the page so
 * its own scripts neither see them nor get in their way.
 */
export class ChromeStorage {
  private world: Promise<number> | undefined;
  private storageKey: string | undefined;
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private readonly host: StorageHost) {}

  /** Starts telling of changes: the page's writes to Local and Session Storage, IndexedDB and Cache Storage. */
  async watch(): Promise<void> {
    if (!this.host.cookiesOnly) await this.host.call('DOMStorage.enable', {}).catch(() => {});
    const key = await this.host
      .call<{ storageKey: string }>('Storage.getStorageKeyForFrame', { frameId: this.host.frameId })
      .then((reply) => reply.storageKey)
      .catch(() => undefined);
    if (!key || this.disposed) return;
    this.storageKey = key;
    await Promise.all([
      this.host.call('Storage.trackIndexedDBForStorageKey', { storageKey: key }),
      this.host.call('Storage.trackCacheStorageForStorageKey', { storageKey: key }),
    ]).catch((error: unknown) => debug('Could not follow the storage of a page', error));
  }

  /** A `DOMStorage.*` or `Storage.*` event of the page. */
  onEvent(method: string, params: unknown): void {
    const p = params as Record<string, any>;
    if (method.startsWith('DOMStorage.')) {
      if (this.host.cookiesOnly || !p.storageId || (this.storageKey && p.storageId.storageKey && p.storageId.storageKey !== this.storageKey)) return;
      const adapter = p.storageId.isLocalStorage ? 'localStorage' : 'sessionStorage';
      const op: StorageOp = method === 'DOMStorage.domStorageItemsCleared' ? 'clear' : method === 'DOMStorage.domStorageItemRemoved' ? 'remove' : 'set';
      this.changed(adapter, op, typeof p.key === 'string' ? p.key : undefined);
      return;
    }
    if (p.storageKey !== undefined && p.storageKey !== this.storageKey) return;
    if (method === 'Storage.indexedDBContentUpdated') this.changed(`idb:${JSON.stringify([p.databaseName, p.objectStoreName])}`);
    else if (method === 'Storage.cacheStorageContentUpdated') this.changed(`cache:${p.cacheName}`);
  }

  /** A store changed, as cookies a response set: told once for changes that come close together. */
  changed(adapter: string, op: StorageOp = 'unknown', key?: string): void {
    if (this.disposed || this.pending.has(adapter)) return;
    const timer = setTimeout(() => {
      this.pending.delete(adapter);
      if (!this.disposed) this.host.emit('storage.change', { adapter, op, ...(key !== undefined && { key }) });
    }, CHANGE_MS);
    timer.unref?.();
    this.pending.set(adapter, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    const key = this.storageKey;
    if (!key) return;
    void this.host.call('Storage.untrackIndexedDBForStorageKey', { storageKey: key }).catch(() => {});
    void this.host.call('Storage.untrackCacheStorageForStorageKey', { storageKey: key }).catch(() => {});
  }

  /** A `storage` command, or a `browser` one for a page of the SDK; `local`: from a viewer on this computer. */
  async command(method: string, params: unknown, from: { local: boolean }): Promise<unknown> {
    const p = (params ?? {}) as { adapter?: unknown; key?: unknown; value?: unknown; meta?: unknown; after?: unknown; limit?: unknown };
    if (method === 'list') return this.list();
    const adapter = String(p.adapter ?? '');
    const key = typeof p.key === 'string' ? p.key : undefined;
    const limit = typeof p.limit === 'number' && Number.isInteger(p.limit) && p.limit >= 0 ? Math.min(p.limit, MAX_STORAGE_PAGE) : undefined;
    const after = typeof p.after === 'string' ? p.after : undefined;
    if (adapter === 'cookies') return this.cookies(method, key, typeof p.value === 'string' ? p.value : '', p.meta as Record<string, unknown> | undefined, from);
    if (this.host.cookiesOnly) throw new Error(`Unknown storage "${adapter}"`);
    if (adapter === 'localStorage' || adapter === 'sessionStorage') {
      if (!['entries', 'get', 'set', 'remove', 'clear'].includes(method)) throw new Error(`${adapter} cannot do "${method}"`);
      const value = typeof p.value === 'string' ? p.value : undefined;
      const limits = { keys: MAX_STORAGE_KEYS, preview: STORAGE_PREVIEW_LENGTH, value: STORAGE_VALUE_LENGTH };
      return this.run(`(${webStorageCommand.toString()})(${JSON.stringify(adapter)}, ${JSON.stringify(method)}, ${JSON.stringify({ key, value })}, ${JSON.stringify(limits)})`);
    }
    if (adapter.startsWith('idb:')) {
      const [db, store] = parseIds(adapter.slice(4));
      if (db === undefined) throw new Error(`Unknown storage "${adapter}"`);
      if (method === 'drop') return this.read('inspectIndexedDb', 'drop', { db, limits: LIMITS }).then(() => null);
      if (store === undefined) return method === 'entries' ? { entries: [], total: 0 } : null;
      const base = { db, store, limits: LIMITS };
      switch (method) {
        case 'entries':
          return this.read('inspectIndexedDb', 'entries', { ...base, after, limit: limit ?? STORAGE_PAGE_SIZE });
        case 'get':
          return this.read('inspectIndexedDb', 'get', { ...base, key });
        case 'set':
          return this.read('inspectIndexedDb', 'set', { ...base, key, value: String(p.value ?? '') }).then(() => null);
        case 'remove':
          return this.read('inspectIndexedDb', 'remove', { ...base, key }).then(() => null);
        case 'clear':
          return this.read('inspectIndexedDb', 'clear', base).then(() => null);
      }
      throw new Error(`IndexedDB cannot do "${method}"`);
    }
    if (adapter.startsWith('cache:')) {
      const base = { cache: adapter.slice(6), limits: LIMITS };
      switch (method) {
        case 'entries':
          return this.read('inspectCaches', 'entries', { ...base, after, limit: limit ?? STORAGE_PAGE_SIZE });
        case 'get':
          return this.read('inspectCaches', 'get', { ...base, key });
        case 'remove':
          return this.read('inspectCaches', 'remove', { ...base, key }).then(() => null);
        case 'drop':
          return this.read('inspectCaches', 'drop', base).then(() => null);
      }
      throw new Error(`A cache cannot do "${method}"`);
    }
    if (adapter === 'serviceWorkers') {
      const entries = () => this.read('inspectServiceWorkers', 'entries', { limits: LIMITS }) as Promise<StorageEntries>;
      switch (method) {
        case 'entries':
          return entries();
        case 'get':
          return (await entries()).entries.find((entry) => entry.key === key) ?? null;
        case 'remove':
          return this.read('inspectServiceWorkers', 'remove', { key, limits: LIMITS }).then(() => null);
      }
      throw new Error(`Service workers cannot do "${method}"`);
    }
    throw new Error(`Unknown storage "${adapter}"`);
  }

  /** The stores, as the SDK lists them: Local and Session Storage, cookies, then each database, cache and the workers. */
  private async list(): Promise<StorageAdapterInfo[]> {
    if (this.host.cookiesOnly) return [COOKIES];
    const plain = (id: string, label: string): StorageAdapterInfo => ({ id, label, readOnly: false, canClear: true });
    const [databases, caches, secure] = await Promise.all([
      (this.read('inspectIndexedDb', 'databases', { limits: LIMITS }) as Promise<IdbDatabaseInfo[]>).catch((error: Error) => error),
      (this.read('inspectCaches', 'caches', { limits: LIMITS }) as Promise<string[]>).catch((error: Error) => error),
      this.run('isSecureContext').catch(() => true),
    ]);
    const adapters: StorageAdapterInfo[] = [plain('localStorage', 'Local Storage'), plain('sessionStorage', 'Session Storage'), COOKIES];
    if (databases instanceof Error) adapters.push({ id: 'IndexedDB:unavailable', label: 'IndexedDB', readOnly: true, canClear: false, note: `Could not read IndexedDB: ${databases.message}` });
    else if (Array.isArray(databases)) adapters.push(...databases.flatMap(databaseAdapters));
    if (caches instanceof Error) {
      // Only a secure context (https, localhost) has Cache Storage and service workers.
      if (secure === false) {
        adapters.push({ id: 'cache:insecure', label: 'Cache Storage', readOnly: true, canClear: false, note: 'This page is not a secure context (https, or localhost), so the browser gives it no Cache Storage and no service workers.' });
        return adapters;
      }
      adapters.push({ id: 'Cache Storage:unavailable', label: 'Cache Storage', readOnly: true, canClear: false, note: `Could not read Cache Storage: ${caches.message}` });
    } else if (Array.isArray(caches)) {
      adapters.push(...caches.map(cacheAdapter));
    }
    adapters.push({
      id: 'serviceWorkers',
      label: 'Service workers',
      readOnly: true,
      canClear: false,
      columns: [
        { id: 'script', label: 'Script' },
        { id: 'state', label: 'State' },
      ],
      paged: true,
      removable: true,
      removeAction: { label: 'Unregister', warning: 'The page keeps its worker until it reloads; after that it runs without it, until it registers one again.' },
    });
    return adapters;
  }

  private async cookies(method: string, key: string | undefined, value: string, meta: Record<string, unknown> | undefined, from: { local: boolean }): Promise<unknown> {
    const all = async () => (await this.host.call<{ cookies: CdpCookie[] }>('Network.getCookies', {})).cookies;
    const find = async (wanted: string | undefined) => (wanted === undefined ? undefined : (await all()).find((cookie) => cookieKey(cookie) === wanted));
    switch (method) {
      case 'entries': {
        const cookies = (await all()).sort((a, b) => a.name.localeCompare(b.name) || a.domain.localeCompare(b.domain) || a.path.localeCompare(b.path));
        return { entries: cookies.slice(0, MAX_STORAGE_KEYS).map((cookie) => cookieEntry(cookie, STORAGE_PREVIEW_LENGTH)), total: cookies.length } satisfies StorageEntries;
      }
      case 'get': {
        const cookie = await find(key);
        return cookie ? cookieEntry(cookie, STORAGE_VALUE_LENGTH) : null;
      }
    }
    // HttpOnly cookies hold what the page's own scripts cannot touch: changed from this computer only.
    if (!from.local) throw new Error(LOCAL_ONLY);
    switch (method) {
      case 'set': {
        if (key === undefined) throw new Error('Which cookie?');
        const current = await find(key);
        const next = current ? edited(current, value, meta ?? {}) : added(key, value, this.host.pageUrl());
        if (current && cookieKey(next) !== key) await this.host.call('Network.deleteCookies', identity(current));
        const reply = await this.host.call<{ success?: boolean }>('Network.setCookie', setParams(next));
        if (reply.success === false) throw new Error(`The browser refused the cookie ${next.name}: check its Domain, Path and Secure for this page`);
        this.changed('cookies');
        return current && cookieKey(next) !== key ? { key: cookieKey(next) } : null;
      }
      case 'remove': {
        const cookie = await find(key);
        if (cookie) await this.host.call('Network.deleteCookies', identity(cookie));
        this.changed('cookies');
        return null;
      }
      case 'clear': {
        // One by one, the page's own: never the whole profile's (`Network.clearBrowserCookies`).
        for (const cookie of await all()) await this.host.call('Network.deleteCookies', identity(cookie));
        this.changed('cookies');
        return null;
      }
    }
    throw new Error(`Cookies cannot do "${method}"`);
  }

  /** Runs one of the SDK's readers in the page's isolated world. */
  private read(reader: 'inspectIndexedDb' | 'inspectCaches' | 'inspectServiceWorkers', method: string, params: object): Promise<unknown> {
    const call =
      reader === 'inspectIndexedDb'
        ? `inspectIndexedDb(${JSON.stringify(method)}, ${JSON.stringify(params)}, (value, size) => serialize(value, size === 'preview' ? ${JSON.stringify(PREVIEW)} : undefined))`
        : `${reader}(${JSON.stringify(method)}, ${JSON.stringify(params)})`;
    return this.run(`(async () => {\n${READERS}\nreturn ${call};\n})()`);
  }

  /** Evaluates in a world of the page's main frame of the bridge's own, made once per page load, and returns the value. */
  private async run(expression: string, again = true): Promise<unknown> {
    this.world ??= this.host
      .call<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: this.host.frameId, worldName: 'capybara' })
      .then((reply) => reply.executionContextId);
    let contextId: number;
    try {
      contextId = await this.world;
    } catch (error) {
      this.world = undefined;
      throw error;
    }
    const reply = await this.host
      .call<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
        expression,
        contextId,
        awaitPromise: true,
        returnByValue: true,
      })
      .catch((error: Error) => {
        // The page navigated in the meantime and took the world with it.
        if (again && /context/i.test(error.message)) return undefined;
        throw error;
      });
    if (!reply) {
      this.world = undefined;
      return this.run(expression, false);
    }
    if (reply.exceptionDetails) {
      const description = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? 'Reading the storage failed';
      throw new Error(description.split('\n')[0]!.replace(/^Error: /, ''));
    }
    return reply.result?.value ?? null;
  }
}

/**
 * Self-contained: runs in the page. Local or Session Storage, read and written as the SDK's adapter does, keys sorted
 * and capped, values cut for a listing.
 */
export function webStorageCommand(
  area: 'localStorage' | 'sessionStorage',
  method: string,
  params: { key?: string; value?: string },
  limits: { keys: number; preview: number; value: number },
): unknown {
  const storage = (globalThis as unknown as Record<string, Storage>)[area]!;
  const size = (text: string) => new TextEncoder().encode(text).length;
  const entry = (key: string, value: string, limit: number) => ({ key, value: value.length > limit ? value.slice(0, limit) : value, size: size(value), truncated: value.length > limit });
  switch (method) {
    case 'entries': {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key !== null) keys.push(key);
      }
      keys.sort();
      return { entries: keys.slice(0, limits.keys).map((key) => entry(key, storage.getItem(key) ?? '', limits.preview)), total: keys.length };
    }
    case 'get': {
      const value = storage.getItem(String(params.key));
      return value === null ? null : entry(String(params.key), value, limits.value);
    }
    case 'set':
      storage.setItem(String(params.key), String(params.value));
      return null;
    case 'remove':
      storage.removeItem(String(params.key));
      return null;
    case 'clear':
      storage.clear();
      return null;
  }
  throw new Error(`Unknown storage command ${method}`);
}

function databaseAdapters(db: IdbDatabaseInfo): StorageAdapterInfo[] {
  const group = `IndexedDB · ${db.name}`;
  if (db.error) return [{ id: `idb:${JSON.stringify([db.name])}`, label: db.name, group, note: db.error, readOnly: true, canClear: false }];
  const drop = {
    label: 'Delete database',
    warning: `Delete the database ${db.name} with every store in it? The app loses what it kept there, until it creates the database again.`,
  };
  return db.stores.map(
    (store): StorageAdapterInfo => ({
      // Names can hold any character: JSON keeps a database and a store apart.
      id: `idb:${JSON.stringify([db.name, store.name])}`,
      label: store.name,
      group,
      note: storeNote(store, db.version),
      readOnly: false,
      canClear: true,
      drop,
      paged: true,
      canAdd: false,
    }),
  );
}

function storeNote(store: IdbStoreInfo, version: number | undefined): string {
  const key = store.keyPath === null ? 'keys kept apart from values' : `key path ${Array.isArray(store.keyPath) ? store.keyPath.join(' + ') : store.keyPath}`;
  return [
    version === undefined ? undefined : `version ${version}`,
    key,
    store.autoIncrement ? 'auto increment' : undefined,
    store.indexes.length > 0 ? `indexes ${store.indexes.join(', ')}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

function cacheAdapter(name: string): StorageAdapterInfo {
  return {
    id: `cache:${name}`,
    label: name,
    group: 'Cache Storage',
    readOnly: true,
    canClear: false,
    columns: [
      { id: 'status', label: 'Status' },
      { id: 'type', label: 'Type' },
    ],
    paged: true,
    removable: true,
    removeAction: { label: 'Remove', warning: 'A service worker that answers from this cache fetches it again, or fails when offline.' },
    drop: {
      label: 'Delete cache',
      warning: `Delete the cache ${name}? A service worker that answers from it fetches everything again, or fails when offline.`,
    },
  };
}

function parseIds(json: string): [string?, string?] {
  try {
    const ids = JSON.parse(json) as unknown;
    return Array.isArray(ids) ? [typeof ids[0] === 'string' ? ids[0] : undefined, typeof ids[1] === 'string' ? ids[1] : undefined] : [];
  } catch {
    return [];
  }
}

function partitionOf(cookie: Pick<CdpCookie, 'partitionKey'>): string {
  const key = cookie.partitionKey;
  return typeof key === 'string' ? key : (key?.topLevelSite ?? '');
}

/** What names a cookie: two of one name can differ by domain, path and partition. */
function cookieKey(cookie: Pick<CdpCookie, 'name' | 'domain' | 'path' | 'partitionKey'>): string {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path, partitionOf(cookie)]);
}

function cookieEntry(cookie: CdpCookie, limit: number): StorageEntry {
  const truncated = cookie.value.length > limit;
  const partition = partitionOf(cookie);
  const expires = cookie.session || cookie.expires < 0 ? '' : new Date(cookie.expires * 1000).toISOString().replace('.000Z', 'Z');
  return {
    key: cookieKey(cookie),
    keyLabel: cookie.name,
    value: truncated ? cookie.value.slice(0, limit) : cookie.value,
    size: Buffer.byteLength(cookie.name) + Buffer.byteLength(cookie.value),
    truncated,
    meta: {
      domain: cookie.domain,
      expiresIn: expiresIn(cookie),
      flags: [cookie.httpOnly && 'HttpOnly', cookie.secure && 'Secure', cookie.sameSite, partition && 'Partitioned'].filter(Boolean).join(' · '),
      path: cookie.path,
      expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite ?? '',
      partition,
    },
    ...(cookie.httpOnly && { secret: true as const }),
  };
}

function expiresIn(cookie: CdpCookie): string {
  if (cookie.session || cookie.expires < 0) return 'Session';
  const left = cookie.expires * 1000 - Date.now();
  if (left <= 0) return 'expired';
  const unit = (n: number, name: string) => `in ${n} ${name}${n === 1 ? '' : 's'}`;
  if (left >= 86_400_000) return unit(Math.round(left / 86_400_000), 'day');
  if (left >= 3_600_000) return unit(Math.round(left / 3_600_000), 'hour');
  return unit(Math.max(1, Math.round(left / 60_000)), 'minute');
}

function identity(cookie: CdpCookie): object {
  return { name: cookie.name, domain: cookie.domain, path: cookie.path, ...(cookie.partitionKey && { partitionKey: cookie.partitionKey }) };
}

/** A cookie with the value and the attributes a viewer gave it. */
function edited(cookie: CdpCookie, value: string, meta: Record<string, unknown>): CdpCookie {
  const text = (id: string, fallback: string) => (typeof meta[id] === 'string' ? (meta[id] as string).trim() : fallback);
  const flag = (id: string, fallback: boolean) => (typeof meta[id] === 'boolean' ? (meta[id] as boolean) : fallback);
  const next: CdpCookie = {
    ...cookie,
    value,
    domain: text('domain', cookie.domain) || cookie.domain,
    path: text('path', cookie.path) || '/',
    httpOnly: flag('httpOnly', cookie.httpOnly),
    secure: flag('secure', cookie.secure),
  };
  const sameSite = text('sameSite', cookie.sameSite ?? '');
  if (sameSite === '') delete next.sameSite;
  else if (['Strict', 'Lax', 'None'].includes(sameSite)) next.sameSite = sameSite;
  else throw new Error(`SameSite is Strict, Lax or None, not ${sameSite}`);
  if (typeof meta.expires === 'string') {
    const when = meta.expires.trim();
    if (when === '') {
      next.session = true;
      next.expires = -1;
    } else {
      const time = Date.parse(when);
      if (Number.isNaN(time)) throw new Error(`Not a date: ${when}`);
      next.session = false;
      next.expires = time / 1000;
    }
  }
  return next;
}

/** A cookie added from the viewer: for the page's host, its whole site's paths, until the browser closes. */
function added(name: string, value: string, pageUrl: string): CdpCookie {
  const host = new URL(pageUrl).hostname;
  return { name, value, domain: host, path: '/', expires: -1, httpOnly: false, secure: false, session: true };
}

/** For `Network.setCookie`: a host-only cookie (no leading dot) is set through a URL of its host, as its server set it. */
function setParams(cookie: CdpCookie): object {
  const hostOnly = !cookie.domain.startsWith('.');
  return {
    name: cookie.name,
    value: cookie.value,
    ...(hostOnly ? { url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path}` } : { domain: cookie.domain }),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite && { sameSite: cookie.sameSite }),
    ...(!cookie.session && cookie.expires > 0 && { expires: cookie.expires }),
    ...(cookie.priority && { priority: cookie.priority }),
    ...(cookie.partitionKey && { partitionKey: cookie.partitionKey }),
  };
}
