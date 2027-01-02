import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createGunzip, createGzip, gzip, type Gzip } from 'node:zlib';
import { RECORDINGS_PATH, type RecordingKind, type RecordingView } from '@capybara-devtools/protocol';
import { debug } from './debug.js';

const compress = promisify(gzip);

/** All recordings together; the oldest make way. */
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/** What a Capybara that did not end well left behind goes after this long, when no Capybara running can still need it. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1_000;

const FILES: Record<RecordingKind, { extension: string; type: string }> = {
  trace: { extension: 'json', type: 'application/json' },
  cpu: { extension: 'cpuprofile', type: 'application/json' },
  heap: { extension: 'heapsnapshot', type: 'application/json' },
  coverage: { extension: 'json', type: 'application/json' },
  lighthouse: { extension: 'html', type: 'text/html; charset=utf-8' },
};

const REPORT_POLICY = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/** A recording's files, for the server that takes over. */
export interface StoredRecording {
  id: string;
  sessionId: string;
  kind: RecordingKind;
  /** The folder its files are in. */
  dir: string;
  /** What it downloads as. */
  name: string;
  /** Bytes its files take. */
  bytes: number;
}

export interface RecordingWriter {
  readonly id: string;
  /** Takes the next part of the file, as text or bytes; resolves once more may come. */
  write(chunk: string | Uint8Array): Promise<void>;
  /** `sessionId`: whose it is, which can be another than it began in. Resolves to the size of the file as it downloads. */
  finish(sessionId: string, view?: RecordingView): Promise<{ size: number; name: string; path: string }>;
  /** Keeps a picture of the page, in order. */
  shot(jpeg: Uint8Array): Promise<void>;
  abort(): Promise<void>;
}

export interface RecordingStore {
  create(kind: RecordingKind): Promise<RecordingWriter>;
  get(id: string): StoredRecording | undefined;
  /** Where its file is, gzipped. */
  path(id: string): string | undefined;
  remove(id: string): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  /** Answers a request under `RECORDINGS_PATH`; the caller checks who asks. */
  serve(req: IncomingMessage, res: ServerResponse): void;
  /** Leaves the files to another server, which is given these. */
  handOver(): StoredRecording[];
  /** Deletes the files that were not handed over. */
  close(): Promise<void>;
}

export interface RecordingStoreOptions {
  dir: string;
  kept?: StoredRecording[];
  maxBytes?: number;
  /** A recording's file was deleted to make room. */
  onEvicted?(recording: StoredRecording): void;
}

/**
 * Recordings as files only their owner may read: they hold what the page held, tokens included. They last as long as
 * Capybara runs, and no session's id, which apps choose, is ever part of a path.
 */
export function createRecordingStore(options: RecordingStoreOptions): RecordingStore {
  const maxBytes = options.maxBytes ?? MAX_TOTAL_BYTES;
  const recordings = new Map<string, StoredRecording>((options.kept ?? []).map((one) => [one.id, one]));
  const own = join(options.dir, `${process.pid}-${randomUUID().slice(0, 8)}`);
  let ready: Promise<void> | undefined;
  let leftToOther = false;

  const prepare = () =>
    (ready ??= (async () => {
      await mkdir(own, { recursive: true, mode: 0o700 });
      await sweep(options.dir, own);
    })());

  const drop = async (id: string) => {
    const recording = recordings.get(id);
    if (!recording) return;
    recordings.delete(id);
    await rm(recording.dir, { recursive: true, force: true }).catch((error: unknown) => debug('Could not delete a recording', error));
  };

  const makeRoom = async () => {
    let total = [...recordings.values()].reduce((sum, one) => sum + one.bytes, 0);
    for (const one of [...recordings.values()]) {
      if (total <= maxBytes || recordings.size <= 1) return;
      total -= one.bytes;
      await drop(one.id);
      options.onEvicted?.(one);
    }
  };

  const open = async (kind: RecordingKind): Promise<RecordingWriter> => {
    await prepare();
    const id = randomUUID();
    const dir = join(own, id);
    await mkdir(dir, { mode: 0o700 });
    const file = join(dir, 'file.gz');
    const out = createWriteStream(file, { mode: 0o600 });
    const zip = createGzip({ level: 6 });
    zip.pipe(out);
    const failed = new Promise<never>((_, reject) => {
      for (const stream of [out, zip] as Array<WriteStream | Gzip>) stream.once('error', reject);
    });
    failed.catch(() => {});
    let size = 0;
    let shots = 0;
    let shotBytes = 0;
    return {
      id,
      async write(chunk) {
        size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        if (!zip.write(chunk)) await Promise.race([once(zip, 'drain'), failed]);
      },
      async shot(jpeg) {
        shotBytes += jpeg.byteLength;
        await writeFile(join(dir, `${shots++}.jpg`), jpeg, { mode: 0o600 });
      },
      async finish(sessionId, view) {
        const closed = once(out, 'close');
        zip.end();
        await Promise.race([closed, failed]);
        if (view) await writeFile(join(dir, 'view.gz'), await compress(JSON.stringify(view)), { mode: 0o600 });
        const name = `capybara-${kind}-${stamp()}.${FILES[kind].extension}`;
        recordings.set(id, { id, sessionId, kind, dir, name, bytes: (await stat(file)).size + shotBytes });
        await makeRoom();
        return { size, name, path: file };
      },
      async abort() {
        zip.destroy();
        out.destroy();
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  };

  return {
    create: open,
    get: (id) => recordings.get(id),
    path: (id) => {
      const recording = recordings.get(id);
      return recording && join(recording.dir, 'file.gz');
    },
    remove: drop,
    async removeSession(sessionId) {
      await Promise.all([...recordings.values()].filter((one) => one.sessionId === sessionId).map((one) => drop(one.id)));
    },
    serve(req, res) {
      const [id = '', part, index] = (req.url ?? '').split('?')[0]!.slice(RECORDINGS_PATH.length).split('/');
      const recording = recordings.get(id);
      const gone = () => void res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('This recording is gone.');
      if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
      if (!recording) return gone();
      // Never cached: the browser's cache would outlive the file. Nor for other sites' pages to take in.
      const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' };
      if (part === 'shots') {
        if (!/^\d{1,4}$/.test(index ?? '')) return gone();
        return send(req, res, join(recording.dir, `${Number(index)}.jpg`), { ...headers, 'content-type': 'image/jpeg' }, false, gone);
      }
      // It has scripts, and text of the page it is about: shown as a page of no origin, which reaches nothing of Capybara's.
      if (part === 'report' && recording.kind === 'lighthouse') return send(req, res, join(recording.dir, 'file.gz'), { ...headers, 'content-type': FILES.lighthouse.type, 'content-security-policy': REPORT_POLICY }, true, gone);
      if (part === 'view') return send(req, res, join(recording.dir, 'view.gz'), { ...headers, 'content-type': 'application/json' }, true, gone);
      if (part) return gone();
      send(req, res, join(recording.dir, 'file.gz'), { ...headers, 'content-type': FILES[recording.kind].type, 'content-disposition': `attachment; filename="${recording.name}"` }, true, gone);
    },
    handOver() {
      leftToOther = true;
      return [...recordings.values()];
    },
    async close() {
      if (leftToOther) return;
      for (const id of [...recordings.keys()]) await drop(id);
      await rm(own, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** A file kept gzipped goes out as it is to a browser, which saves what was in it, and unzipped to what cannot read that. */
function send(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>, zipped: boolean, gone: () => void): void {
  const plain = zipped && !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  const stream = createReadStream(file);
  stream.once('error', () => (res.headersSent ? res.destroy() : gone()));
  stream.once('open', () => {
    res.writeHead(200, { ...headers, ...(zipped && !plain && { 'content-encoding': 'gzip' }) });
    if (req.method === 'HEAD') {
      stream.destroy();
      res.end();
      return;
    }
    if (plain) stream.pipe(createGunzip()).once('error', () => res.destroy()).pipe(res);
    else stream.pipe(res);
  });
  res.once('close', () => stream.destroy());
}

/** Deletes the folders of processes that are gone, once they are a day old: their recordings may have been handed over. */
async function sweep(dir: string, own: string): Promise<void> {
  const names = await readdir(dir).catch(() => []);
  await Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      if (path === own || !/^\d+-[\da-f]{8}$/.test(name)) return;
      const age = Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now());
      if (age < LEFT_BEHIND_MS || running(Number(name.split('-')[0]))) return;
      await rm(path, { recursive: true, force: true }).catch((error: unknown) => debug('Could not delete old recordings', error));
    }),
  );
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `20270102-003412`, in this computer's time. */
function stamp(date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

