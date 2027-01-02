import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LighthouseJob, LighthouseReply } from './lighthouse.js';

// Runs Lighthouse in a process of its own: it is large, keeps the processor busy for seconds, and is ended with the
// process. Told what to do by its first message; answers with one, and goes.

process.once('message', (job: LighthouseJob) => {
  const answer = (reply: LighthouseReply) => process.send!(reply, () => process.exit(0));
  measure(job).then(answer, (error: unknown) => answer({ error: error instanceof Error ? error.message : String(error) }));
});
/** The browser Capybara opened for it. */
let opened: { close(): Promise<void> } | undefined;
// Capybara is gone, and nobody else closes its browser.
process.once('disconnect', () => void Promise.resolve(opened?.close()).finally(() => process.exit(0)));

async function measure({ folder, browser: browserURL, url, device, seed, offGlobal }: LighthouseJob): Promise<LighthouseReply> {
  const load = (...path: string[]) => import(pathToFileURL(join(folder, 'node_modules', ...path)).href);
  const { default: lighthouse, desktopConfig } = await load('lighthouse', 'core', 'index.js');
  const { default: puppeteer } = await load('puppeteer-core', 'lib', 'puppeteer', 'puppeteer-core.js');
  const browser = await puppeteer.connect({ browserURL, defaultViewport: null });
  opened = browser;
  const page = await browser.newPage();
  // The page is measured without Capybara's SDK, which would add a session for it too.
  await page.evaluateOnNewDocument((name: string) => void ((globalThis as Record<string, unknown>)[name] = true), offGlobal);
  if (seed) {
    const cdp = await page.createCDPSession();
    if (seed.cookies.length > 0) await cdp.send('Network.setCookies', { cookies: seed.cookies });
    await cdp.detach();
    await page.evaluateOnNewDocument(
      (origin: string, stores: Record<'localStorage' | 'sessionStorage', Array<[string, string]>>) => {
        if ((globalThis as unknown as { location: { origin: string } }).location.origin !== origin) return;
        for (const name of ['localStorage', 'sessionStorage'] as const) {
          try {
            for (const [key, value] of stores[name]) if (globalThis[name].getItem(key) === null) globalThis[name].setItem(key, value);
          } catch {
            // full, or not allowed here
          }
        }
      },
      seed.origin,
      { localStorage: seed.localStorage, sessionStorage: seed.sessionStorage },
    );
  }
  const result = await lighthouse(url, { logLevel: 'silent', output: 'html', disableStorageReset: true }, device === 'desktop' ? desktopConfig : undefined, page);
  if (!result) throw new Error('Lighthouse gave no result');
  return { lhr: result.lhr, html: result.report };
}
