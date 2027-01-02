import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { capybaraDataDir } from './data-dir.js';
import { LIGHTHOUSE_DOWNLOAD, LIGHTHOUSE_PACKAGES, LIGHTHOUSE_VERSION } from './lighthouse-packages.js';

const unzip = promisify(gunzip);
const AT_ONCE = 8;
/** Bytes it takes on disk, without the files left out. */
export const LIGHTHOUSE_DISK = 66_000_000;
/** Types, source maps and read-mes: a third of it, and nothing that runs. */
const LEFT_OUT = /\.(?:map|d\.[cm]?ts|md|markdown|flow)$/i;

const toolsDir = (dataDir: string) => join(dataDir, 'tools');
export const lighthouseDir = (dataDir = capybaraDataDir()) => join(toolsDir(dataDir), `lighthouse-${LIGHTHOUSE_VERSION}`);

export function isLighthouseInstalled(dataDir = capybaraDataDir()): boolean {
  return existsSync(join(lighthouseDir(dataDir), 'node_modules', 'lighthouse', 'package.json'));
}

export const lighthouseInstall = (dataDir = capybaraDataDir()) => ({
  version: LIGHTHOUSE_VERSION,
  packages: LIGHTHOUSE_PACKAGES.length,
  download: LIGHTHOUSE_DOWNLOAD,
  disk: LIGHTHOUSE_DISK,
  folder: lighthouseDir(dataDir),
});

export interface InstallOptions {
  dataDir?: string;
  packages?: typeof LIGHTHOUSE_PACKAGES;
  /** npx passes on the registry its user set, as a company's own. */
  registry?: string;
  signal?: AbortSignal;
  /** 0 to 1. */
  onProgress?(share: number): void;
}

/**
 * Downloads the packages Lighthouse takes, each at the version and with the checksum Capybara was released with, and
 * unpacks them without running anything of theirs. It takes no npm, which the desktop app may not find. All of it is
 * there or none: it is put in its place once it is whole.
 */
export async function installLighthouse({
  dataDir = capybaraDataDir(),
  packages = LIGHTHOUSE_PACKAGES,
  registry = process.env.npm_config_registry || 'https://registry.npmjs.org/',
  signal,
  onProgress,
}: InstallOptions = {}): Promise<string> {
  const target = lighthouseDir(dataDir);
  const tools = toolsDir(dataDir);
  const making = join(tools, `.making-${randomUUID().slice(0, 8)}`);
  await mkdir(making, { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  const ends = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let done = 0;
  const waiting = [...packages];
  const work = async () => {
    for (let one = waiting.shift(); one; one = waiting.shift()) {
      ends.throwIfAborted();
      await unpack(await download(one, registry, ends), join(making, 'node_modules', ...one[0].split('/')));
      onProgress?.(++done / packages.length);
    }
  };
  try {
    let cause: unknown;
    // All of them end before what they made is deleted: one still writing would bring its folder back.
    const ended = await Promise.allSettled(
      Array.from({ length: AT_ONCE }, () =>
        work().catch((error: unknown) => {
          cause ??= error;
          stop.abort();
          throw error;
        }),
      ),
    );
    if (ended.some(({ status }) => status === 'rejected')) throw cause;
    await writeFile(join(making, 'package.json'), '{"private":true,"type":"module"}\n');
    await rename(making, target).catch((error: unknown) => {
      // Another Capybara had it there first.
      if (!isLighthouseInstalled(dataDir)) throw error;
    });
  } finally {
    await rm(making, { recursive: true, force: true }).catch(() => {});
  }
  // Older versions, which nothing asks for any more.
  for (const name of await readdir(tools)) if (/^lighthouse-/.test(name) && join(tools, name) !== target) await rm(join(tools, name), { recursive: true, force: true }).catch(() => {});
  return target;
}

async function download([path, version, sha512]: readonly [string, string, string], registry: string, signal: AbortSignal): Promise<Buffer> {
  const name = path.split('node_modules/').pop()!;
  const url = `${registry.replace(/\/*$/, '/')}${name}/-/${name.split('/').pop()}-${version}.tgz`;
  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`Could not download Lighthouse: ${new URL(url).host} cannot be reached`);
  }
  if (!response.ok) throw new Error(`Could not download Lighthouse: ${new URL(url).host} answered ${response.status} for ${name}@${version}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha512').update(bytes).digest('base64') !== sha512) throw new Error(`Lighthouse was not installed: what ${new URL(url).host} sent for ${name}@${version} is not what Capybara was released with`);
  return bytes;
}

/** Files of an npm tarball, which has them all under one folder. Links and anything that would leave `dir` are left out. */
async function unpack(tarball: Buffer, dir: string): Promise<void> {
  const tar = await unzip(tarball);
  const made = new Set<string>();
  let longName: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header[0] === 0) break;
    const field = (from: number, to: number) => header.toString('utf8', from, to).split('\0', 1)[0]!;
    const size = Number.parseInt(field(124, 136).trim() || '0', 8);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156]!);
    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? longName;
      continue;
    }
    if (type === 'L') {
      longName = body.toString('utf8').split('\0', 1)[0];
      continue;
    }
    const prefix = field(345, 500);
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = undefined;
    if ((type !== '0' && type !== '\0') || LEFT_OUT.test(name)) continue;
    const file = resolve(dir, name.split('/').slice(1).join('/'));
    if (!file.startsWith(resolve(dir) + sep)) continue;
    const folder = dirname(file);
    if (!made.has(folder)) {
      await mkdir(folder, { recursive: true });
      made.add(folder);
    }
    await writeFile(file, body);
  }
}
