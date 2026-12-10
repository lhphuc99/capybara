/**
 * `@capybara-devtools/web/vite`: a Vite plugin that runs `init()` in the page before the app's own scripts, and sends
 * the header that lets Chrome sample which functions ran. It runs in Node inside Vite, so it imports nothing of the SDK:
 * the page loads the SDK through the module the plugin serves.
 */

export interface CapybaraViteOptions {
  /** Shown in Capybara's app menu. Defaults to the page title. */
  appName?: string;
  /** Port Capybara listens on, as set by `capybara --port` or `CAPYBARA_PORT`. Default 7357. */
  port?: number;
  /** Machine running Capybara. Defaults to the host the page was loaded from. */
  host?: string;
  /** `false` leaves the page as it is. */
  enabled?: boolean;
  /**
   * More options of `init()`, as long as they are plain data (numbers, strings, arrays, objects): they are written
   * into the page. For functions, such as `sanitizeState`, call `init()` in a file of its own and pass it as `setup`.
   */
  init?: Record<string, unknown>;
  /** A file of the project, such as `./src/capybara.ts`, that calls `init()` itself: the page runs it first instead. */
  setup?: string;
  /** Send `Document-Policy: js-profiling`, so Chrome samples which functions run in a slow interaction. Default true. */
  profile?: boolean;
  /**
   * Also run in `vite build` and `vite preview`, with `allowProduction`, to measure a production build. Off by
   * default, so a build has no SDK in it.
   */
  build?: boolean;
  /**
   * The module that runs first in the browser, such as `./app/entry.client.tsx`, for frameworks that render pages on
   * a server and serve no index.html of their own.
   */
  entry?: string;
}

/** What a Vite config holds that the plugin reads. */
interface ViteConfigLike {
  server?: { headers?: Record<string, unknown> };
  preview?: { headers?: Record<string, unknown> };
}

/** What the plugin adds to the config. */
interface ConfigAdditions {
  server?: { headers?: Record<string, string> };
  preview?: { headers?: Record<string, string> };
}

interface HtmlTag {
  tag: string;
  attrs?: Record<string, string | boolean>;
  children?: string;
  injectTo?: 'head' | 'body' | 'head-prepend' | 'body-prepend';
}

interface DevServerLike {
  middlewares: { use(handler: (req: unknown, res: unknown, next: () => void) => void): unknown };
  config: { logger: { warn(message: string): void } };
}

/** The part of Vite's `Plugin` this plugin uses, which keeps it a Vite `Plugin` without a dependency on Vite. */
export interface CapybaraVitePlugin {
  name: string;
  apply(config: unknown, env: { command: 'build' | 'serve'; isPreview?: boolean }): boolean;
  config(config: ViteConfigLike, env: { command: 'build' | 'serve'; isPreview?: boolean }): ConfigAdditions;
  configResolved(config: { root: string }): void;
  configureServer(server: DevServerLike): void;
  resolveId(id: string): string | undefined;
  load(id: string): string | undefined;
  transform(this: { environment?: { name?: string } } | void, code: string, id: string, options?: { ssr?: boolean }): string | undefined;
  transformIndexHtml: { order: 'pre'; handler(html: string): HtmlTag[] };
}

const VIRTUAL = 'virtual:capybara-devtools/init';
// The leading NUL keeps other plugins off the module, as Vite's convention for virtual modules says.
const RESOLVED = `\0${VIRTUAL}`;
const SDK = '@capybara-devtools/web';
/** A page that has not loaded by then probably comes from a framework that serves no index.html. */
const NO_PAGE_WARNING_MS = 10_000;

export default function capybara(options: CapybaraViteOptions = {}): CapybaraVitePlugin {
  if (options.setup && options.init) throw new Error('capybara(): pass `init` or `setup`, not both: the file given as `setup` calls init() itself.');
  checkPlainData(options.init, 'init');
  let root = '';
  let building = false;
  let pageServed = false;

  const initModule = () => {
    if (options.setup) return `import ${JSON.stringify(fromRoot(options.setup))};\n`;
    const settings = {
      ...options.init,
      ...(options.appName !== undefined && { appName: options.appName }),
      ...(options.port !== undefined && { port: options.port }),
      ...(options.host !== undefined && { host: options.host }),
      // A build is measured on purpose, or the plugin would not run in it.
      ...(building && { allowProduction: true }),
    };
    return `import { init } from ${JSON.stringify(SDK)};\ninit(${JSON.stringify(settings)});\n`;
  };

  return {
    name: 'capybara-devtools',

    apply: (_config, env) => options.enabled !== false && (env.command === 'serve' ? !env.isPreview || options.build === true : options.build === true),

    config(config, env) {
      building = env.command === 'build';
      const header = options.profile === false ? undefined : { 'Document-Policy': 'js-profiling' };
      // No optimizeDeps.include: Vite finds the SDK while it crawls the first page load and does not reload for it (checked
      // with Vite 8), and forcing a linked SDK into its cache would keep serving the old one after a rebuild.
      return {
        ...(header && !hasHeader(config.server?.headers, 'Document-Policy') && { server: { headers: header } }),
        ...(header && options.build && !hasHeader(config.preview?.headers, 'Document-Policy') && { preview: { headers: header } }),
      };
    },

    configResolved(config) {
      root = config.root;
    },

    configureServer(server) {
      if (options.entry) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      server.middlewares.use((_req, _res, next) => {
        timer ??= setTimeout(() => {
          if (!pageServed) {
            server.config.logger.warn(
              "[capybara] No index.html was served, so init() was not added to a page. If the framework renders pages on a server, pass the module that runs first in the browser as `entry`, e.g. capybara({ entry: './app/entry.client.tsx' }).",
            );
          }
        }, NO_PAGE_WARNING_MS);
        (timer as { unref?: () => void }).unref?.();
        next();
      });
    },

    resolveId: (id) => (id === VIRTUAL ? RESOLVED : undefined),

    load: (id) => (id === RESOLVED ? initModule() : undefined),

    transform(code, id, transformOptions) {
      if (!options.entry || transformOptions?.ssr) return undefined;
      const environment = this && 'environment' in this ? this.environment : undefined;
      if (environment?.name && environment.name !== 'client') return undefined;
      if (id.split('?')[0] !== joinPath(root, options.entry)) return undefined;
      pageServed = true;
      return `import ${JSON.stringify(VIRTUAL)};\n${code}`;
    },

    transformIndexHtml: {
      // Before Vite's own handling, which turns an inline module script into one the dev server serves.
      order: 'pre',
      handler() {
        pageServed = true;
        // Module scripts run in the order of the page, and this one comes first, so init() runs before the app's code.
        return [{ tag: 'script', attrs: { type: 'module' }, children: `import ${JSON.stringify(VIRTUAL)};`, injectTo: 'head-prepend' }];
      },
    },
  };
}

/** A path of the project as Vite serves it: `/src/capybara.ts` for `./src/capybara.ts`. */
function fromRoot(file: string): string {
  return `/${file.replace(/\\/g, '/').replace(/^\.?\/+/, '')}`;
}

function joinPath(root: string, file: string): string {
  return `${root.replace(/\\/g, '/').replace(/\/+$/, '')}${fromRoot(file)}`;
}

function hasHeader(headers: Record<string, unknown> | undefined, name: string): boolean {
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === name.toLowerCase());
}

/** Throws for what JSON would drop or change on the way into the page, naming where it is. */
function checkPlainData(value: unknown, path: string): void {
  if (value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value)) return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) checkPlainData(item, `${path}[${index}]`);
    return;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) checkPlainData(item, `${path}.${key}`);
    return;
  }
  const kind = typeof value === 'object' ? ((value as object).constructor?.name ?? 'object') : typeof value;
  throw new Error(
    `capybara(): \`${path}\` is a ${kind}, which cannot be written into the page. Call init() in a file of its own instead, and pass that file as \`setup\`.`,
  );
}
