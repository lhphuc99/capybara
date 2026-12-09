import type { Plugin, PluginContext } from '@capybara-devtools/core';
import { createElement, forwardRef, useRef, version } from 'react';

// React Native's <Image> loads in native code (RCTImageLoader, Fresco), which reports to no network inspector, so an
// image that fails leaves nothing in the Network tab. Its error (and load) events still reach JS: Capybara puts a
// component of its own in place of react-native's Image export, which adds them to remote images and calls the
// app's handlers too. Only failures by default: a list of pictures loads hundreds, which would fill the history. ImageBackground and Animated.Image use React Native's component directly, and expo-image and
// react-native-fast-image are components of their own: none of them is seen.

const REMOTE = /^https?:\/\//i;
/** How OkHttp, through Fresco, words an answer it did not want (React Native 0.86): the status is in it. */
const HTTP_CODE = /\bcode=(\d{3}), message=/;
/** The same image ending the same way this soon after is a list's next row or a re-render, not a new request. */
const SAME_OUTCOME_MS = 1_000;
const MAX_REMEMBERED = 500;

type Outcome = { loaded: true; width?: number; height?: number } | { error: string; status?: number; headers?: Record<string, string> };

interface Seen {
  uri: string;
  start: number;
  settled: boolean;
}

export function imagesPlugin(reactNative: () => Record<string, unknown> | undefined, isIgnored: (url: string) => boolean, loads = false): Plugin {
  return {
    name: 'images',
    setup(ctx) {
      const module = reactNative();
      return module ? watchImages(ctx, module, isIgnored, loads) : undefined;
    },
  };
}

/**
 * Puts the watching component in place of `reactNative.Image`, react-native's exports; returns how to put it back.
 * `loads`: record the images that load too, not only those that fail.
 */
export function watchImages(ctx: PluginContext, reactNative: Record<string, unknown>, isIgnored: (url: string) => boolean, loads = false): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(reactNative, 'Image');
  let Original: unknown;
  try {
    Original = reactNative.Image;
  } catch {
    return () => {};
  }
  if (!descriptor?.configurable || (typeof Original !== 'function' && (typeof Original !== 'object' || Original === null))) return () => {};
  let active = true;
  const outcomes = new Map<string, number>();

  const record = (seen: Seen, outcome: Outcome) => {
    if (!active) return;
    try {
      const now = Date.now();
      const key = `${'error' in outcome ? 'error' : 'load'} ${seen.uri}`;
      const before = outcomes.get(key);
      outcomes.delete(key);
      outcomes.set(key, now);
      if (outcomes.size > MAX_REMEMBERED) outcomes.delete(outcomes.keys().next().value!);
      if (before !== undefined && now - before < SAME_OUTCOME_MS) return;
      const id = `img-${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const duration = Math.max(0, now - seen.start);
      ctx.emit('network.request', { id, initiator: 'image', method: 'GET', url: seen.uri, headers: {}, observed: 'events' }, seen.start);
      if ('loaded' in outcome) {
        const size = outcome.width && outcome.height ? `${outcome.width}×${outcome.height}` : undefined;
        ctx.emit('network.response', { id, status: 0, headers: {}, duration, loaded: true, ...(size && { body: { kind: 'binary', summary: `Image ${size}` } }) });
        return;
      }
      ctx.emit('network.error', {
        id,
        message: outcome.error,
        duration,
        ...(outcome.status !== undefined && { status: outcome.status }),
        ...(outcome.headers && { headers: outcome.headers }),
      });
      // React Native shows nothing when an image fails.
      ctx.emit('log', { level: 'warn', source: 'api', args: [`Image failed to load${outcome.status ? ` (${outcome.status})` : ''}: ${seen.uri}`] });
    } catch {
      // recording never breaks the app's image
    }
  };

  const render = (props: Record<string, any>, ref: unknown) => {
    // Called on every render, before the early return: hooks keep their order.
    const seen = useRef<Seen | null>(null);
    const uri = active ? remoteUri(props.source) : undefined;
    const pass = ref === undefined ? props : { ...props, ref };
    if (!uri || isIgnored(uri)) return createElement(Original as never, pass);
    if (seen.current?.uri !== uri) seen.current = { uri, start: Date.now(), settled: false };
    const current = seen.current;
    const settle = (outcome: Outcome) => {
      if (current.settled) return;
      current.settled = true;
      record(current, outcome);
    };
    return createElement(Original as never, {
      ...pass,
      ...(loads && {
        onLoad(event: { nativeEvent?: { source?: { width?: number; height?: number } } }) {
          settle({ loaded: true, width: event?.nativeEvent?.source?.width, height: event?.nativeEvent?.source?.height });
          return props.onLoad?.(event);
        },
      }),
      onError(event: { nativeEvent?: { error?: unknown; responseCode?: unknown; httpResponseHeaders?: unknown } }) {
        settle(errorOutcome(event?.nativeEvent));
        return props.onError?.(event);
      },
    });
  };
  // React 19 gives a function component its ref in props; React 18 needs forwardRef for it.
  const Image: any = Number.parseInt(version, 10) >= 19 ? (props: Record<string, any>) => render(props, undefined) : forwardRef(render);
  // getSize, prefetch, queryCache, resolveAssetSource and the rest: the original's own functions.
  for (const [name, value] of Object.entries(Original as object)) if (typeof value === 'function' && name !== 'render') Image[name] = value;
  Image.displayName = 'Image';

  try {
    Object.defineProperty(reactNative, 'Image', { configurable: true, enumerable: descriptor.enumerable ?? true, get: () => Image });
  } catch {
    return () => {};
  }
  return () => {
    active = false;
    try {
      Object.defineProperty(reactNative, 'Image', descriptor);
    } catch {
      // the wrapper stays, passing everything through
    }
  };
}

/** The http(s) address a source loads, the first of a list of sizes; undefined for bundled assets, data: and files. */
function remoteUri(source: unknown): string | undefined {
  const first = Array.isArray(source) ? source.find((item) => typeof item?.uri === 'string' && REMOTE.test(item.uri)) : source;
  const uri = (first as { uri?: unknown } | null | undefined)?.uri;
  return typeof uri === 'string' && REMOTE.test(uri) ? uri : undefined;
}

function errorOutcome(event: { error?: unknown; responseCode?: unknown; httpResponseHeaders?: unknown } | undefined): Outcome {
  const error = typeof event?.error === 'string' && event.error ? event.error : 'The image failed to load';
  // iOS gives the status and headers; Android has the status only in its words.
  const code = typeof event?.responseCode === 'number' ? event.responseCode : Number(HTTP_CODE.exec(error)?.[1]);
  const headers = event?.httpResponseHeaders;
  return {
    error,
    ...(Number.isInteger(code) && code >= 100 && code < 600 && { status: code }),
    ...(headers !== null && typeof headers === 'object' && !Array.isArray(headers) && { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])) }),
  };
}
