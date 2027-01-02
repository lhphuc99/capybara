import { MAX_SOCKET_MESSAGE_SIZE } from '@capybara-devtools/protocol';
import { NETWORK_GLOBAL, type BridgeNetworkInfo } from '../bridge.js';
import type { Plugin } from '../client.js';
import { hookEventSource } from './eventsource.js';
import { patchBeacon } from './network/beacon.js';
import { isXhrFetch, patchFetch } from './network/fetch.js';
import type { Mocks } from './network/mock.js';
import type { Resend } from './network/resend.js';
import { resolveSettings, type NetworkPluginOptions } from './network/settings.js';
import { requestTiming } from './network/timing.js';
import { patchXhr } from './network/xhr.js';
import { hookWebSockets } from './websocket.js';

export type { NetworkPluginOptions } from './network/settings.js';

/** Vite's dev server channel. */
const DEV_TOOL_PROTOCOLS = ['vite-hmr', 'vite-ping'];

export function networkPlugin(options: NetworkPluginOptions = {}, mocks?: Mocks, resend?: Resend): Plugin {
  return {
    name: 'network',
    setup(ctx) {
      const settings = resolveSettings(options);
      if (mocks) settings.mocks = mocks;
      if (resend) settings.resend = resend;
      const ignoreUrls = (options.ignoreUrls ?? []).map((pattern) =>
        typeof pattern === 'string' ? pattern : { source: pattern.source, flags: pattern.flags },
      );
      // For Capybara's Chrome bridge: it records fetch and XHR in the SDK's place while it reads the page.
      const scope = globalThis as Record<string, unknown>;
      const told: BridgeNetworkInfo = { version: 1, ignoreUrls, redactHeaders: options.redactHeaders ?? [], maxBodySize: settings.maxBody };
      scope[NETWORK_GLOBAL] = told;
      if (options.timing !== false) settings.timing = requestTiming(ctx);
      if (options.callSites !== false && ctx.callSites) settings.sites = ctx.callSites;
      const { sites } = settings;
      const teardowns: Array<() => void> = [
        () => settings.failures.stop(),
        () => settings.timing?.stop(),
        () => {
          if (scope[NETWORK_GLOBAL] === told) delete scope[NETWORK_GLOBAL];
        },
      ];
      const fetchOverXhr = options.xhr !== false && isXhrFetch();
      if (options.fetch !== false && !fetchOverXhr) teardowns.push(patchFetch(ctx, settings));
      if (options.xhr !== false) teardowns.push(patchXhr(ctx, settings, fetchOverXhr));
      // Two frames of the SDK's above the app's: this function, and the constructor the app called.
      const takeSite = sites ? () => sites.take('request', 2).site : undefined;
      if (options.eventSource !== false) teardowns.push(hookEventSource(ctx.emit, settings.isIgnored, takeSite));
      if (options.beacon !== false) teardowns.push(patchBeacon(ctx, settings));
      if (options.websocket !== false) {
        teardowns.push(
          hookWebSockets(ctx.emit, {
            ignoreUrls,
            ignoreProtocols: DEV_TOOL_PROTOCOLS,
            maxMessage: options.maxMessageSize ?? MAX_SOCKET_MESSAGE_SIZE,
            ...(takeSite && { takeSite }),
          }),
        );
      }
      return () => {
        for (const teardown of teardowns) teardown();
      };
    },
  };
}
