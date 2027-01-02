import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { PerfRecordingPayload } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { installLighthouse, isLighthouseInstalled, lighthouseDir } from '../src/lighthouse-install.js';
import { LIGHTHOUSE_PACKAGES } from '../src/lighthouse-packages.js';
import { LighthouseRunner, summarize, type LighthouseHost, type LighthouseReply, type LighthouseResult } from '../src/lighthouse.js';
import { createRecordingStore } from '../src/recordings.js';
import { createServer, type CapybaraServer } from '../src/server.js';

const LHR = JSON.parse(readFileSync(new URL('./fixtures/lighthouse.json', import.meta.url), 'utf8')) as LighthouseResult;

let dir: string;
const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capybara-lh-test-'));
});
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
  rmSync(dir, { recursive: true, force: true });
});

/** A tarball as npm makes them. */
function tarball(files: Record<string, string>, type = '0'): Buffer {
  const parts: Buffer[] = [];
  const add = (name: string, text: string, kind: string) => {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0);
    header.write('0000644\0', 100);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write(kind, 156);
    header.write('ustar\0', 257);
    parts.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  for (const [name, text] of Object.entries(files)) {
    if (name.length > 100) {
      const record = ` path=${name}\n`;
      add('PaxHeader', `${String(record.length + 3)}${record}`, 'x');
    }
    add(name, text, type);
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** npm's registry, with these packages. */
async function registry(packages: Record<string, Buffer>, { lie = '', hold = false } = {}) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url!);
    if (hold) return;
    const found = Object.entries(packages).find(([name]) => req.url === `/${name.split('node_modules/').pop()}/-/${name.split('/').pop()}-1.0.0.tgz`);
    if (!found) return void res.writeHead(404).end();
    res.end(found[0] === lie ? tarball({ 'package/index.js': 'evil()' }) : found[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    asked,
    registry: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    packages: Object.entries(packages).map(([name, bytes]) => [name, '1.0.0', createHash('sha512').update(bytes).digest('base64')] as const),
  };
}

describe('installing Lighthouse', () => {
  const long = `package/${'deep/'.repeat(24)}file.js`;
  const good = { lighthouse: tarball({ 'package/package.json': '{}', 'package/core/index.js': 'run()', 'package/core/index.d.ts': 'x', 'package/core/index.js.map': 'x', [long]: 'deep' }), '@a/b/node_modules/c': tarball({ 'package/c.js': 'c' }) };

  it('takes each package to its place, without what does not run, and the older version away', async () => {
    mkdirSync(join(dir, 'tools', 'lighthouse-1.0.0'), { recursive: true });
    const npm = await registry(good);
    const told: number[] = [];
    expect(isLighthouseInstalled(dir)).toBe(false);
    await installLighthouse({ dataDir: dir, ...npm, onProgress: (share) => told.push(share) });
    expect(isLighthouseInstalled(dir)).toBe(true);
    const modules = join(lighthouseDir(dir), 'node_modules');
    expect(readFileSync(join(modules, 'lighthouse', 'core', 'index.js'), 'utf8')).toBe('run()');
    expect(readdirSync(join(modules, 'lighthouse', 'core'))).toEqual(['index.js']);
    expect(readFileSync(join(modules, 'lighthouse', long.slice('package/'.length)), 'utf8')).toBe('deep');
    expect(readFileSync(join(modules, '@a', 'b', 'node_modules', 'c', 'c.js'), 'utf8')).toBe('c');
    expect(npm.asked.sort()).toEqual(['/c/-/c-1.0.0.tgz', '/lighthouse/-/lighthouse-1.0.0.tgz']);
    expect(told).toEqual([0.5, 1]);
    expect(readdirSync(join(dir, 'tools'))).toHaveLength(1);
  });

  it('leaves nothing behind when a package is not the one it was released with, cannot be had, or it is stopped', async () => {
    const empty = () => expect(readdirSync(join(dir, 'tools'))).toEqual([]);
    await expect(installLighthouse({ dataDir: dir, ...(await registry(good, { lie: 'lighthouse' })) })).rejects.toThrow('is not what Capybara was released with');
    empty();
    const npm = await registry(good);
    await expect(installLighthouse({ dataDir: dir, ...npm, packages: [...npm.packages, ['gone', '1.0.0', 'x']] })).rejects.toThrow('answered 404 for gone@1.0.0');
    empty();
    await expect(installLighthouse({ dataDir: dir, packages: npm.packages, registry: 'http://127.0.0.1:9/' })).rejects.toThrow('127.0.0.1:9 cannot be reached');
    empty();
    const stop = new AbortController();
    const held = installLighthouse({ dataDir: dir, ...(await registry(good, { hold: true })), signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    await expect(held).rejects.toThrow();
    empty();
    expect(isLighthouseInstalled(dir)).toBe(false);
  });

  it('writes nowhere but into the package, and no links', async () => {
    const npm = await registry({ lighthouse: tarball({ 'package/package.json': '{}', 'package/../../../../out.js': 'x', 'package/ok.js': 'x' }), linked: tarball({ 'package/link.js': '' }, '2') });
    await installLighthouse({ dataDir: dir, ...npm });
    expect(existsSync(join(dir, 'out.js'))).toBe(false);
    expect(readdirSync(join(lighthouseDir(dir), 'node_modules', 'lighthouse')).sort()).toEqual(['ok.js', 'package.json']);
    expect(existsSync(join(lighthouseDir(dir), 'node_modules', 'linked'))).toBe(false);
  });

  it('knows a checksum for every package', () => {
    expect(LIGHTHOUSE_PACKAGES.length).toBeGreaterThan(50);
    for (const [path, version, sha512] of LIGHTHOUSE_PACKAGES) expect([path, /^\d/.test(version), Buffer.from(sha512, 'base64').length]).toEqual([path, true, 64]);
    expect(LIGHTHOUSE_PACKAGES.some(([path]) => path === 'lighthouse')).toBe(true);
  });
});

describe('what a report comes to', () => {
  const summary = summarize(LHR, 'mobile');

  it('has the scores and the metrics behind the first', () => {
    expect(summary).toMatchObject({ version: '13.9.1', device: 'mobile', url: 'http://localhost:5798/' });
    expect(summary.scores.map(({ id, score }) => [id, score])).toEqual([['performance', 93], ['accessibility', 33], ['best-practices', 92], ['seo', 73], ['agentic-browsing', 50]]);
    expect(summary.metrics.map(({ id }) => id)).toEqual(['FCP', 'LCP', 'TBT', 'CLS', 'SI']);
    expect(summary.metrics[0]).toMatchObject({ text: '2.6 s', title: 'First Contentful Paint' });
    expect(summary.passed).toBeGreaterThan(20);
  });

  it('lists what to fix, the costliest first, with what it is about', () => {
    const of = (category: string) => summary.findings.filter((one) => one.category === category);
    const [first] = of('performance');
    expect(first).toMatchObject({ id: 'render-blocking-insight', savedMs: 1_950, items: [{ text: 'http://localhost:5798/slow.css' }, { text: 'http://localhost:5798/big.js', wastedMs: 1_951 }] });
    expect(of('performance').find((one) => one.id === 'unused-css-rules')).toMatchObject({ savedBytes: 26_000 });
    expect(of('accessibility').find((one) => one.id === 'image-alt')).toMatchObject({ title: 'Image elements do not have [alt] attributes', items: [{ text: 'body > img', detail: '<img src="/a.png" width="40" height="40">' }] });
    expect(of('best-practices').find((one) => one.id === 'errors-in-console')!.items[0]).toEqual({ text: 'cart failed', detail: 'http://localhost:5798/:1' });
    // Lighthouse's Markdown, and its link to read more, are left out.
    for (const one of summary.findings) expect(one.description).not.toMatch(/\]\(|`|Learn/);
    // The metrics are no findings, nor is what does not apply or passed.
    expect(summary.findings.some((one) => one.id === 'largest-contentful-paint')).toBe(false);
  });
});

describe('running Lighthouse', () => {
  const CHROME = { name: 'Chrome', executable: '/nowhere' };
  const action = { kind: 'lighthouse', url: 'http://localhost:5798/', device: 'mobile' } as const;
  const installed = () => {
    mkdirSync(join(lighthouseDir(dir), 'node_modules', 'lighthouse'), { recursive: true });
    writeFileSync(join(lighthouseDir(dir), 'node_modules', 'lighthouse', 'package.json'), '{}');
  };
  function runner(host: Partial<LighthouseHost> = {}) {
    const store = createRecordingStore({ dir: join(dir, 'recordings') });
    cleanups.push(() => store.close());
    const told: PerfRecordingPayload[] = [];
    const jobs: any[] = [];
    const lighthouse = new LighthouseRunner({
      store,
      dataDir: dir,
      browsers: () => [CHROME],
      tell: (_session, recording) => void told.push(recording),
      measure: async (job): Promise<LighthouseReply> => {
        jobs.push(job);
        return { lhr: LHR, html: '<!doctype html>report' };
      },
      ...host,
    });
    const over = async () => {
      await vi.waitFor(() => expect(['done', 'failed']).toContain(told.at(-1)?.state));
      return told.at(-1)!;
    };
    return { lighthouse, store, told, jobs, over };
  }

  it('asks before it downloads anything, and then goes on by itself', async () => {
    const install = vi.fn(async ({ onProgress }: any) => {
      onProgress(0.05);
      onProgress(0.5);
      installed();
      return dir;
    });
    const { lighthouse, told, over } = runner({ install });
    const asked = await lighthouse.run('s1', action);
    expect(asked).toMatchObject({ install: { version: '13.9.1', packages: LIGHTHOUSE_PACKAGES.length, folder: lighthouseDir(dir) } });
    expect([install.mock.calls.length, told.length]).toEqual([0, 0]);
    expect(await lighthouse.run('s1', { ...action, install: true })).toEqual({ id: expect.any(String) });
    expect((await over()).state).toBe('done');
    expect(told.map((one) => one.progress)).toEqual([0, 0.5, undefined, undefined]);
  });

  it('keeps the report, and says what changed since the last one of the page', async () => {
    installed();
    const { lighthouse, store, jobs, over } = runner();
    const { id } = (await lighthouse.run('s1', action)) as { id: string };
    const first = await over();
    expect(first).toMatchObject({ id, kind: 'lighthouse', state: 'done', file: expect.stringMatching(/^capybara-lighthouse-.*\.html$/) });
    expect(first.lighthouse!.beforeAt).toBeUndefined();
    expect(store.get(id)?.sessionId).toBe('s1');
    expect(jobs[0]).toEqual({ folder: lighthouseDir(dir), url: 'http://localhost:5798/', device: 'mobile', offGlobal: '__CAPYBARA_OFF__' });
    // After a reload the page is another session.
    await lighthouse.run('s2', action);
    await vi.waitFor(async () => expect((await over()).lighthouse?.beforeAt).toBeDefined());
    const again = (await over()).lighthouse!;
    expect(again.scores[0]).toMatchObject({ score: 93, before: 93 });
    expect(again.metrics[0]!.before).toBe(again.metrics[0]!.value);
    await lighthouse.run('s2', { ...action, device: 'desktop' });
    await vi.waitFor(async () => expect((await over()).lighthouse).toMatchObject({ device: 'desktop' }));
    expect((await over()).lighthouse!.beforeAt).toBeUndefined();
  });

  it('measures a page signed in with what the page has, and only on its own origin', async () => {
    installed();
    const { lighthouse, jobs, over } = runner();
    const seed = { origin: 'http://localhost:5798', cookies: [{ name: 'sid', value: '1' }], localStorage: [['a', '1']] as Array<[string, string]>, sessionStorage: [] };
    await expect(lighthouse.run('s1', { ...action, signedIn: true })).rejects.toThrow('read through Chrome');
    await expect(lighthouse.run('s1', { ...action, url: 'https://other.test/', signedIn: true }, async () => seed)).rejects.toThrow('does not go to https://other.test');
    await lighthouse.run('s1', { ...action, signedIn: true }, async () => seed);
    expect((await over()).lighthouse!.signedIn).toBe(true);
    expect(jobs).toMatchObject([{ seed }]);
    const asked = vi.fn(async () => seed);
    await vi.waitFor(() => lighthouse.run('s1', action, asked));
    expect(asked).not.toHaveBeenCalled();
  });

  it('says why it cannot, one page at a time, and stops when told to', async () => {
    installed();
    await expect(runner({ browsers: () => [] }).lighthouse.run('s1', action)).rejects.toThrow('takes Chrome');
    await expect(runner().lighthouse.run('s1', { ...action, url: 'file:///etc/passwd' })).rejects.toThrow('starts with http://');
    await expect(runner().lighthouse.run('s1', { ...action, device: 'watch' as never })).rejects.toThrow('mobile or desktop');
    const broken = runner({ measure: async () => ({ lhr: { ...LHR, runtimeError: { code: 'NO_FCP', message: 'The page did not paint any content. [Learn more](https://x.test)' } }, html: '' }) });
    await broken.lighthouse.run('s1', action);
    expect(await broken.over()).toMatchObject({ state: 'failed', error: 'Lighthouse could not measure the page: The page did not paint any content.' });
    await vi.waitFor(() => expect(readdirSync(join(dir, 'recordings')).flatMap((one) => readdirSync(join(dir, 'recordings', one)))).toEqual([]));

    const slow = runner({ measure: (_job, _browser, signal) => new Promise((_, fail) => signal.addEventListener('abort', () => fail(new Error('x')))) });
    const { id } = (await slow.lighthouse.run('s1', action)) as { id: string };
    await expect(slow.lighthouse.run('s2', action)).rejects.toThrow('running already');
    slow.lighthouse.stop('another');
    expect(slow.told.at(-1)?.state).toBe('recording');
    slow.lighthouse.stop(id);
    expect(await slow.over()).toMatchObject({ state: 'failed', error: 'Stopped' });
  });
});

describe('Lighthouse from the UI', () => {
  const lan = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;
  let server: CapybaraServer;
  let port: number;
  async function start(extra: object = {}) {
    mkdirSync(join(lighthouseDir(dir), 'node_modules', 'lighthouse'), { recursive: true });
    writeFileSync(join(lighthouseDir(dir), 'node_modules', 'lighthouse', 'package.json'), '{}');
    server = createServer({ port: 0, host: '127.0.0.1', recordingsDir: join(dir, 'recordings'), lighthouse: { dataDir: dir, browsers: () => [{ name: 'Chrome', executable: '/nowhere' }], measure: async () => ({ lhr: LHR, html: '<!doctype html><title>Report</title>' }) }, ...extra });
    ({ port } = await server.start());
    cleanups.push(() => server.close());
  }
  async function connect(path: string, options: WebSocket.ClientOptions = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin: `http://127.0.0.1:${port}`, ...options });
    cleanups.push(() => socket.terminate());
    const messages: any[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    return { messages, send: (message: object) => socket.send(JSON.stringify(message)), next: (test: (message: any) => boolean) => vi.waitFor(() => messages.find(test) ?? Promise.reject(new Error(JSON.stringify(messages).slice(0, 800)))) };
  }
  const app = async (id: string, info: object) => {
    const one = await connect('/client', { origin: undefined });
    one.send({ t: 'hello', protocol: 1, session: { id, appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, url: 'http://localhost:5798/', ...info } });
    await one.next((m) => m.t === 'welcome');
  };
  const ask = { kind: 'lighthouse', url: 'http://localhost:5798/', device: 'mobile' };

  it('becomes a recording of the page, whose report opens as a page that reaches nothing of Capybara’s', async () => {
    await start();
    await app('web-1', {});
    await app('native-1', { platform: 'ios' });
    const ui = await connect('/viewer');
    expect((await ui.next((m) => m.t === 'init')).server.lighthouse).toBe(true);
    ui.send({ t: 'perf', id: 'a', sessionId: 'native-1', action: ask });
    expect(await ui.next((m) => m.id === 'a')).toMatchObject({ ok: false, error: 'Lighthouse measures web pages' });
    ui.send({ t: 'perf', id: 'b', sessionId: 'web-1', action: ask });
    const { result } = await ui.next((m) => m.id === 'b');
    await ui.next((m) => m.t === 'events' && m.events.some((event: any) => event.kind === 'perf.recording' && event.payload.state === 'done'));
    const response = await fetch(`http://127.0.0.1:${port}/recordings/${result.id}/report`);
    expect(await response.text()).toBe('<!doctype html><title>Report</title>');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBeNull();
    const policy = response.headers.get('content-security-policy')!;
    expect(policy).toMatch(/^sandbox /);
    expect(policy).not.toContain('allow-same-origin');
    expect(policy).toContain("connect-src 'none'");
    expect((await fetch(`http://127.0.0.1:${port}/recordings/${result.id}`)).headers.get('content-disposition')).toContain('attachment');
  });

  it.skipIf(!lan)('is for this computer only, and not offered without a browser', async () => {
    await start({ host: undefined, remoteUi: true });
    await app('web-1', {});
    const device = await connect('/viewer', { localAddress: lan });
    expect((await device.next((m) => m.t === 'init')).server.lighthouse).toBeUndefined();
    device.send({ t: 'perf', id: 'd', sessionId: 'web-1', action: ask });
    expect(await device.next((m) => m.id === 'd')).toMatchObject({ ok: false, error: expect.stringContaining('Only the computer Capybara runs on') });
    await server.close();
    await start({ lighthouse: { dataDir: dir, browsers: () => [] } });
    expect((await (await connect('/viewer')).next((m) => m.t === 'init')).server.lighthouse).toBeUndefined();
  });
});
