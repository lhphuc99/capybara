import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import capybara, { type CapybaraViteOptions } from '../src/vite.js';

const VIRTUAL = 'virtual:capybara-devtools/init';
const serve = { command: 'serve' } as const;
const build = { command: 'build' } as const;
const preview = { command: 'serve', isPreview: true } as const;

/** The module the page imports, as the plugin serves it in `env`. */
function initModule(options: CapybaraViteOptions = {}, env: { command: 'serve' | 'build' } = serve) {
  const plugin = capybara(options);
  plugin.config({}, env);
  plugin.configResolved({ root: '/app' });
  return plugin.load(plugin.resolveId(VIRTUAL)!);
}

describe('capybara() for Vite', () => {
  it('is a Vite plugin', () => {
    const plugin: Plugin = capybara();
    expect(plugin.name).toBe('capybara-devtools');
  });

  it('runs with the dev server only, unless asked to measure a build', () => {
    expect(capybara().apply(undefined, serve)).toBe(true);
    expect(capybara().apply(undefined, build)).toBe(false);
    expect(capybara().apply(undefined, preview)).toBe(false);
    expect(capybara({ build: true }).apply(undefined, build)).toBe(true);
    expect(capybara({ build: true }).apply(undefined, preview)).toBe(true);
    expect(capybara({ enabled: false }).apply(undefined, serve)).toBe(false);
  });

  it('calls init() with the options given, and allows production only in a build', () => {
    expect(initModule({ appName: 'Shop', port: 7400, init: { state: { context: false } } })).toBe(
      'import { init } from "@capybara-devtools/web";\ninit({"state":{"context":false},"appName":"Shop","port":7400});\n',
    );
    expect(initModule({ build: true }, build)).toBe('import { init } from "@capybara-devtools/web";\ninit({"allowProduction":true});\n');
    expect(initModule({ setup: './src/capybara.ts' })).toBe('import "/src/capybara.ts";\n');
    expect(capybara().load('/src/main.tsx')).toBeUndefined();
  });

  it('refuses what cannot be written into the page', () => {
    expect(() => capybara({ init: { state: { sanitizeState: (state: unknown) => state } } })).toThrow(
      'capybara(): `init.state.sanitizeState` is a function, which cannot be written into the page.',
    );
    expect(() => capybara({ init: { state: { actionsDenylist: [/^@@/] } } })).toThrow('`init.state.actionsDenylist[0]` is a RegExp');
    expect(() => capybara({ init: {}, setup: './src/capybara.ts' })).toThrow('pass `init` or `setup`, not both');
  });

  it("sends the header for sampling, keeping the project's own", () => {
    const header = { 'Document-Policy': 'js-profiling' };
    expect(capybara().config({}, serve)).toEqual({ server: { headers: header } });
    expect(capybara({ build: true }).config({}, build)).toMatchObject({ server: { headers: header }, preview: { headers: header } });
    expect(capybara().config({ server: { headers: { 'document-policy': 'js-profiling=?0' } } }, serve)).not.toHaveProperty('server');
    expect(capybara({ profile: false }).config({}, serve)).not.toHaveProperty('server');
  });

  it('imports init() first in the entry of a framework that serves no index.html, in the browser only', () => {
    const plugin = capybara({ entry: './app/entry.client.tsx' });
    plugin.configResolved({ root: '/repo/app-root/' });
    const client = { environment: { name: 'client' } };
    expect(plugin.transform.call(client, 'hydrate();', '/repo/app-root/app/entry.client.tsx?v=1')).toBe(`import "${VIRTUAL}";\nhydrate();`);
    expect(plugin.transform.call(client, 'x', '/repo/app-root/app/root.tsx')).toBeUndefined();
    expect(plugin.transform.call({ environment: { name: 'ssr' } }, 'x', '/repo/app-root/app/entry.client.tsx')).toBeUndefined();
    expect(plugin.transform.call(undefined, 'x', '/repo/app-root/app/entry.client.tsx', { ssr: true })).toBeUndefined();
    expect(capybara().transform.call(client, 'x', '/repo/app-root/app/entry.client.tsx')).toBeUndefined();
  });
});

describe('capybara() in a Vite dev server', () => {
  let server: ViteDevServer | undefined;
  let root = '';

  afterEach(async () => {
    await server?.close();
    server = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("puts init() before the app's own scripts, as a module the dev server serves", async () => {
    root = mkdtempSync(join(tmpdir(), 'capybara-vite-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/main.ts'), 'console.log("app");\n');
    const html = '<!doctype html><html><head><title>Shop</title><script type="module" src="/src/head.ts"></script></head><body><script type="module" src="/src/main.ts"></script></body></html>';
    writeFileSync(join(root, 'index.html'), html);
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [capybara({ appName: 'Shop' })],
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const page = await server.transformIndexHtml('/index.html', html);
    const scripts = [...page.matchAll(/<script[^>]*src="([^"]+)"/g)].map((match) => match[1]);
    // Vite's own client comes first; nothing of the app runs before init().
    expect(scripts.slice(1)).toEqual(['/index.html?html-proxy&index=0.js', '/src/head.ts', '/src/main.ts']);
    const proxy = await server.transformRequest('/index.html?html-proxy&index=0.js');
    expect(proxy?.code).toContain(`import "/@id/__x00__${VIRTUAL}"`);
    expect(server.config.server.headers).toMatchObject({ 'Document-Policy': 'js-profiling' });
  });
});
