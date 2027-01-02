// Writes src/lighthouse-packages.ts: every package Lighthouse takes, at the version and with the checksum npm has now.
// Capybara downloads just these when someone asks for Lighthouse, and nothing that differs by a byte.
// Usage: node scripts/lock-lighthouse.mjs <version>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Give the version of Lighthouse, e.g. 13.9.1');
const dir = mkdtempSync(join(tmpdir(), 'capybara-lighthouse-'));
try {
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', `lighthouse@${version}`], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  const { packages } = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  const rows = [];
  for (const [path, one] of Object.entries(packages)) {
    // Types are for writing code against it.
    if (path === '' || one.dev || one.optional || /node_modules\/(?:@types\/[^/]+|undici-types)$/.test(path)) continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const expected = `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${one.version}.tgz`;
    if (one.resolved !== expected) throw new Error(`${path} comes from ${one.resolved}`);
    if (!/^sha512-[\w+/]+=*$/.test(one.integrity ?? '')) throw new Error(`${path} has no sha512`);
    if (one.hasInstallScript) console.warn(`${path} has an install script, which is not run`);
    rows.push([path.slice('node_modules/'.length), one.version, one.integrity.slice('sha512-'.length)]);
  }
  // Asked for whole: npm's CDN does not say how long they are.
  const sizes = await Promise.all(
    rows.map(async ([path, v, sha]) => {
      const name = path.slice(path.lastIndexOf('node_modules/') === -1 ? 0 : path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const bytes = Buffer.from(await (await fetch(`https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${v}.tgz`)).arrayBuffer());
      if (createHash('sha512').update(bytes).digest('base64') !== sha) throw new Error(`${path} is not what the lock file says`);
      return bytes.length;
    }),
  );
  const download = sizes.reduce((sum, size) => sum + size, 0);
  writeFileSync(
    new URL('../src/lighthouse-packages.ts', import.meta.url),
    `// Made by scripts/lock-lighthouse.mjs: run it again to take another version.\n\nexport const LIGHTHOUSE_VERSION = '${version}';\n/** Bytes, for all of them. */\nexport const LIGHTHOUSE_DOWNLOAD = ${download};\n\n/** Where each goes under node_modules, its version, and the sha512 of its tarball on npm. */\nexport const LIGHTHOUSE_PACKAGES: ReadonlyArray<readonly [path: string, version: string, sha512: string]> = [\n${rows.map((row) => `  [${row.map((part) => `'${part}'`).join(', ')}],`).join('\n')}\n];\n`,
  );
  console.log(`${rows.length} packages, ${(download / 1e6).toFixed(1)} MB to download`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
