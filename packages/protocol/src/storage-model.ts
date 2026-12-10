import type { StorageAdapterInfo } from './index.js';

/**
 * The stores of a session: the app's, and those Capybara's Chrome reads beside a page's SDK (`browser.list`), which
 * take the place of the app's of the same id, as its cookies, HttpOnly ones included, for the SDK's `document.cookie`.
 * Each of Chrome's says so in `plugin`, which its commands go to.
 */
export function mergeAdapters(app: readonly StorageAdapterInfo[], browser: readonly StorageAdapterInfo[]): StorageAdapterInfo[] {
  const chrome = new Map(browser.map((adapter): [string, StorageAdapterInfo] => [adapter.id, { ...adapter, plugin: 'browser' }]));
  const merged = app.map((adapter) => chrome.get(adapter.id) ?? adapter);
  for (const [id, adapter] of chrome) if (!app.some((one) => one.id === id)) merged.push(adapter);
  return merged;
}
