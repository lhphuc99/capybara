import type { PluginContext } from '../../client.js';
import { defineOwn, randomId } from '../../utils.js';
import { absoluteUrl, previewRequestBody } from './body.js';
import type { Settings } from './settings.js';

/**
 * Records navigator.sendBeacon: the data it sends and whether the browser queued it. The app never sees a response,
 * so none is recorded. The record is sent at once: a beacon is often the page's last word, and a batch waiting for
 * its timer goes with the page.
 */
export function patchBeacon(ctx: PluginContext, settings: Settings): () => void {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  const original = nav?.sendBeacon;
  if (!nav || typeof original !== 'function') return () => {};
  let active = true;
  const patched = function sendBeacon(this: Navigator, url: string | URL, data?: BodyInit | null): boolean {
    // The browser's own errors, such as a bad URL, reach the app as they would without the SDK.
    const queued = original.apply(this, arguments as unknown as [string | URL, (BodyInit | null)?]);
    if (!active) return queued;
    try {
      const href = absoluteUrl(String(url));
      if (!settings.isIgnored(href)) {
        // Taken here, where the app's call is one frame up: this patch.
        const site = settings.sites?.take('request', 1).site;
        const body = previewRequestBody(data, settings.maxBody, typeof data === 'string' ? 'text/plain;charset=UTF-8' : undefined);
        ctx.emit('network.request', {
          id: randomId(),
          initiator: 'beacon',
          method: 'POST',
          url: href,
          headers: {},
          ...(body && { body }),
          oneWay: true,
          queued,
          ...(site !== undefined && { site }),
        });
        ctx.flush?.();
      }
    } catch {
      // never surface SDK failures to the app
    }
    return queued;
  };
  // Browsers keep sendBeacon on Navigator.prototype; the wrapper goes on the navigator, and leaving takes it off.
  const ownBefore = Object.getOwnPropertyDescriptor(nav, 'sendBeacon');
  try {
    defineOwn(nav, 'sendBeacon', patched);
  } catch {
    return () => {};
  }
  return () => {
    active = false;
    try {
      if (nav.sendBeacon !== patched) return;
      if (ownBefore) Object.defineProperty(nav, 'sendBeacon', ownBefore);
      else delete (nav as { sendBeacon?: unknown }).sendBeacon;
    } catch {
      // a navigator frozen since keeps the wrapper, which now only passes calls on
    }
  };
}
