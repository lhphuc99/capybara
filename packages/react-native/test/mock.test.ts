import { initClient, type CapybaraClient, type Plugin } from '@capybara-devtools/core';
import type { MockRule } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockAnswers } from '../src/mock-xhr.js';

/** React Native's: its networking module calls these methods, and the XHR sends its own events. */
class NativeXHR extends EventTarget {
  _requestId: number | null = null;
  _sent = false;
  _response: unknown = '';
  _aborted = false;
  readyState = 0;
  status = 0;
  timeout = 0;
  responseType = '';
  responseHeaders: Record<string, string> = {};
  sends = 0;
  aborts: unknown[] = [];
  open() {
    this.readyState = 1;
  }
  setRequestHeader() {}
  getAllResponseHeaders() {
    return Object.entries(this.responseHeaders).map(([name, value]) => `${name}: ${value}`).join('\r\n');
  }
  get responseText() {
    return this._response as string;
  }
  get response() {
    return this._response;
  }
  send() {
    if (this._sent) throw new Error('Request has already been sent');
    this._sent = true;
    this.sends++;
    this._requestId = 7;
    queueMicrotask(() => {
      this.__didReceiveResponse(7, 200, { 'content-type': 'text/plain' }, 'u');
      this.__didReceiveData(7, 'from the server');
      this.__didCompleteResponse(7, '', false);
    });
  }
  abort() {
    if (this._requestId) this.aborts.push(this._requestId);
    this.dispatchEvent(new Event('abort'));
    this.readyState = 4;
    this.dispatchEvent(new Event('loadend'));
    this.readyState = 0;
  }
  __didReceiveResponse(id: number, status: number, headers: Record<string, string>, _url: string) {
    if (id !== this._requestId) return;
    this.status = status;
    this.responseHeaders = headers;
    this.readyState = 2;
  }
  __didReceiveData(id: number, data: unknown) {
    if (id !== this._requestId) return;
    this._response = data;
    this.readyState = 3;
  }
  __didCompleteResponse(id: number, error: string, timedOut: boolean) {
    if (id !== this._requestId) return;
    this.readyState = 4;
    this._requestId = null;
    if (error) this.status = 0;
    this.dispatchEvent(new Event(timedOut ? 'timeout' : error ? 'error' : 'load'));
    this.dispatchEvent(new Event('loadend'));
  }
}

type Recorded = { kind: string; payload: any };
let at = 0;
const rule = (url: string, extra: Partial<MockRule> = {}): MockRule => ({ id: `m${++at}`, enabled: true, match: { kind: 'contains', url }, action: 'respond', by: 'ui', at, ...extra });
let client: CapybaraClient | undefined;

/** The SDK as an app starts it, with its events and a way to give it rules, as the server does. */
function harness(rules: MockRule[]) {
  const events: Recorded[] = [];
  const spy: Plugin = { name: 'spy' };
  client = initClient({ plugins: [spy], logs: false, state: false }, false, () => ({
    host: 'localhost',
    session: { appName: 'App', platform: 'ios', sdk: { name: 'test', version: '0' } },
    errors: { name: 'errors' },
    networkNoise: [],
    mocks: { answers: () => mockAnswers()! },
  }));
  const socket = FakeSocket.last!;
  socket.onopen?.();
  socket.onmessage?.({ data: JSON.stringify({ t: 'welcome', lastSeq: 0 }) });
  socket.onmessage?.({ data: JSON.stringify({ t: 'mocks', rules }) });
  const of = (kind: string) => {
    events.length = 0;
    for (const sent of socket.sent) if (sent.t === 'events') events.push(...sent.events);
    return events.filter((event) => event.kind === kind).map((event) => event.payload);
  };
  return { of };
}

class FakeSocket {
  static last: FakeSocket | undefined;
  readyState = 1;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor() {
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
}

describe('React Native’s XHR under mock rules', () => {
  beforeEach(() => {
    vi.stubGlobal('XMLHttpRequest', NativeXHR);
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    client?.stop();
    vi.unstubAllGlobals();
  });
  const request = (url: string, setup: (xhr: NativeXHR) => void = () => {}) => {
    const xhr = new XMLHttpRequest() as unknown as NativeXHR;
    const ended = new Promise<void>((resolve) => xhr.addEventListener('loadend', () => resolve()));
    (xhr as unknown as XMLHttpRequest).open('GET', url);
    setup(xhr);
    xhr.send();
    return { xhr, ended };
  };

  it('answers, fails, times out and changes an answer through the methods the native side calls', async () => {
    const { of } = harness([rule('/ok', { status: 201, body: '{"a":1}' }), rule('/fail', { action: 'fail' }), rule('/slow', { delayMs: 60_000 }), rule('/real', { action: 'modify', status: 500, body: 'changed' })]);
    const ok = request('http://shop.test/ok');
    await ok.ended;
    expect([ok.xhr.status, ok.xhr.responseText, ok.xhr.sends]).toEqual([201, '{"a":1}', 0]);
    await request('http://shop.test/fail').ended;
    await request('http://shop.test/slow', (xhr) => (xhr.timeout = 10)).ended;
    const real = request('http://shop.test/real');
    await real.ended;
    expect([real.xhr.status, real.xhr.responseText, real.xhr.sends]).toEqual([500, 'changed', 1]);
    await vi.waitFor(() => expect(of('network.error')).toHaveLength(2));
    expect(of('network.response').map(({ status }) => status)).toEqual([201, 500]);
    expect(of('network.error').map(({ message }) => message)).toEqual(['Network request failed', 'Request timed out']);
  });

  it('never tells the native side of a request it does not know', async () => {
    harness([rule('/slow', { delayMs: 60_000 })]);
    const { xhr, ended } = request('http://shop.test/slow');
    xhr.abort();
    await ended;
    expect(xhr.aborts).toEqual([]);
  });

  it('are not taken where the XHR has other methods', () => {
    const { __didReceiveData: taken } = NativeXHR.prototype;
    delete (NativeXHR.prototype as Partial<NativeXHR>).__didReceiveData;
    expect(mockAnswers()).toBeUndefined();
    NativeXHR.prototype.__didReceiveData = taken;
    expect(mockAnswers()).toBeDefined();
  });
});
