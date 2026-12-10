// @vitest-environment happy-dom
import type { PluginContext } from '@capybara-devtools/core';
import { act, Component, createElement, createRef, forwardRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchImages } from '../src/images.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stands for React Native's Image: it renders nothing and keeps the props it got, handlers included. */
let rendered: Array<Record<string, any>>;
function FakeImage(props: Record<string, any>) {
  rendered.push(props);
  return null;
}
FakeImage.getSize = () => 'size';
FakeImage.prefetch = () => 'prefetch';

let reactNative: Record<string, unknown>;
let events: Array<{ kind: string; payload: any; ts?: number }>;
let unwatch: () => void;
let container: HTMLElement;
let root: Root;

/** The component types React made fibers for under the root, in order. */
function componentTypes(): unknown[] {
  const key = Object.keys(container).find((name) => name.startsWith('__reactContainer$'))!;
  const types: unknown[] = [];
  const walk = (fiber: any) => {
    for (let node = fiber; node; node = node.sibling) {
      if (typeof node.type === 'function' || (typeof node.type === 'object' && node.type !== null)) types.push(node.type);
      walk(node.child);
    }
  };
  // The container keeps the root's first fiber; the tree on screen hangs from its FiberRoot's current one.
  walk((container as any)[key].stateNode.current.child);
  return types;
}
/** Watches `Image` as the only export of a react-native stand-in, for the cases with another kind of component. */
function watchOnly(Image: unknown) {
  unwatch();
  reactNative = {
    get Image() {
      return Image;
    },
  };
  unwatch = watchImages(ctx(), reactNative, () => false);
}
const ctx = (): PluginContext => ({ emit: (kind, payload, ts) => events.push({ kind, payload, ts }), serialize: (value) => value as never, console });
const render = (props: Record<string, any>) =>
  act(async () => root.render(createElement(reactNative.Image as never, props)));
const last = () => rendered.at(-1)!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  rendered = [];
  events = [];
  // As react-native's exports are: an object literal with a getter per component.
  reactNative = {
    get Image() {
      return FakeImage;
    },
  };
  unwatch = watchImages(ctx(), reactNative, (url) => url.includes('/ignored/'));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  unwatch();
  vi.useRealTimers();
});

describe('watchImages', () => {
  it("puts a component of its own in react-native's exports, keeping Image's own functions, and puts the original back", () => {
    expect(reactNative.Image).not.toBe(FakeImage);
    expect((reactNative.Image as typeof FakeImage).getSize()).toBe('size');
    expect((reactNative.Image as typeof FakeImage).prefetch()).toBe('prefetch');
    unwatch();
    expect(reactNative.Image).toBe(FakeImage);
  });

  it('records an image that failed, with the status in Android\'s words or iOS\'s fields, and calls the app\'s handler', async () => {
    const appOnError = vi.fn();
    await render({ source: { uri: 'https://cdn.test/a.png' }, onError: appOnError });
    vi.setSystemTime(Date.now() + 120);
    const android = { nativeEvent: { error: 'Unexpected HTTP code Response{protocol=http/1.1, code=403, message=Forbidden, url=https://cdn.test/a.png}' } };
    last().onError(android);
    // Only once: Android may report an error twice.
    last().onError(android);
    expect(appOnError).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.kind)).toEqual(['network.request', 'network.error', 'log']);
    expect(events[0]!.payload).toEqual({ id: events[0]!.payload.id, initiator: 'image', method: 'GET', url: 'https://cdn.test/a.png', headers: {}, observed: 'events' });
    expect(events[1]!.payload).toEqual({ id: events[0]!.payload.id, message: android.nativeEvent.error, duration: 120, status: 403 });
    expect(events[2]!.payload).toEqual({ level: 'warn', source: 'api', args: ['Image failed to load (403): https://cdn.test/a.png'] });

    events = [];
    await render({ source: { uri: 'https://cdn.test/b.png' } });
    last().onError({ nativeEvent: { error: 'Failed to load https://cdn.test/b.png', responseCode: 404, httpResponseHeaders: { 'Content-Type': 'text/plain' } } });
    expect(events[1]!.payload).toMatchObject({ status: 404, headers: { 'Content-Type': 'text/plain' } });
    events = [];
    await render({ source: { uri: 'https://down.test/c.png' } });
    last().onError({ nativeEvent: { error: 'Could not connect to the server.' } });
    expect(events[1]!.payload).toEqual({ id: expect.any(String), message: 'Could not connect to the server.', duration: 0 });
  });

  it("leaves the app's onLoad alone and records no loaded image unless asked to", async () => {
    const appOnLoad = vi.fn();
    await render({ source: { uri: 'https://cdn.test/fine.png' }, onLoad: appOnLoad });
    expect(last().onLoad).toBe(appOnLoad);
    expect(events).toEqual([]);
  });

  it('records a loaded image with its size when asked to, once for the same image in the same second', async () => {
    unwatch();
    unwatch = watchImages(ctx(), reactNative, () => false, true);
    const appOnLoad = vi.fn();
    await render({ source: [{ uri: 'https://cdn.test/small.png', width: 50 }, { uri: 'https://cdn.test/big.png', width: 500 }], onLoad: appOnLoad });
    last().onLoad({ nativeEvent: { source: { width: 50, height: 40 } } });
    expect(appOnLoad).toHaveBeenCalledTimes(1);
    expect(events.map((event) => [event.kind, event.payload.url ?? event.payload.loaded])).toEqual([
      ['network.request', 'https://cdn.test/small.png'],
      ['network.response', true],
    ]);
    expect(events[1]!.payload).toMatchObject({ status: 0, loaded: true, body: { kind: 'binary', summary: 'Image 50×40' } });
    // The next row of a list with the same picture, from the cache.
    await act(async () => root.render(createElement('div', null, createElement(reactNative.Image as never, { key: 'other', source: { uri: 'https://cdn.test/small.png' } }))));
    last().onLoad({ nativeEvent: {} });
    expect(events).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1_500);
    await render({ source: { uri: 'https://cdn.test/small.png' }, key: 'later' });
    last().onLoad({ nativeEvent: {} });
    expect(events).toHaveLength(4);
  });

  it('leaves bundled assets, data: URLs and ignored URLs as they are, and passes refs on', async () => {
    for (const source of [7, { uri: 'data:image/png;base64,AAAA' }, { uri: 'https://cdn.test/ignored/x.png' }]) {
      const onError = vi.fn();
      await render({ source, onError });
      expect(last().onError).toBe(onError);
    }
    expect(events).toEqual([]);
    const ref = createRef();
    await render({ source: { uri: 'https://cdn.test/r.png' }, ref });
    expect(last().ref).toBe(ref);
  });

  it("calls React Native's Image within its own component, so an image costs no component more, hooks and all", async () => {
    let renders = 0;
    function HookedImage(props: Record<string, any>) {
      const [count] = useState(() => ++renders);
      rendered.push({ ...props, count });
      return null;
    }
    watchOnly(HookedImage);
    await render({ source: { uri: 'https://cdn.test/h.png' } });
    await render({ source: { uri: 'https://cdn.test/h.png' }, style: { width: 1 } });
    expect(componentTypes()).toEqual([reactNative.Image]);
    expect(rendered.map((props) => props.count)).toEqual([1, 1]);
    last().onError({ nativeEvent: { error: 'boom' } });
    expect(events.map((event) => event.kind)).toEqual(['network.request', 'network.error', 'log']);
  });

  it('calls a forwardRef Image (React Native on React 18) with its ref, within its own component', async () => {
    const Forwarded = forwardRef((props: Record<string, any>, ref) => {
      rendered.push({ ...props, refArgument: ref, refInProps: 'ref' in props });
      return null;
    });
    watchOnly(Forwarded);
    const ref = createRef();
    await render({ source: { uri: 'https://cdn.test/f.png' }, ref });
    expect(componentTypes()).toEqual([reactNative.Image]);
    expect(last()).toMatchObject({ refArgument: ref, refInProps: false, source: { uri: 'https://cdn.test/f.png' } });
    last().onError({ nativeEvent: { error: 'gone' } });
    expect(events[1]).toMatchObject({ kind: 'network.error', payload: { message: 'gone' } });
  });

  it('renders any other kind of Image, a class, as a child', async () => {
    class ClassImage extends Component<Record<string, any>> {
      override render() {
        rendered.push(this.props);
        return null;
      }
    }
    watchOnly(ClassImage);
    await render({ source: { uri: 'https://cdn.test/c.png' } });
    expect(componentTypes()).toEqual([reactNative.Image, ClassImage]);
    last().onError({ nativeEvent: {} });
    expect(events[0]).toMatchObject({ kind: 'network.request', payload: { url: 'https://cdn.test/c.png' } });
  });
});
