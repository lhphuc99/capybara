import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  emptySessionModel,
  epochOf,
  hasRow,
  momentOf,
  momentText,
  offsetText,
  pageClock,
  pageEventsOf,
  requestOfResource,
  statusTone,
  timelineOf,
  timelineSteps,
  type CapybaraEvent,
  type EventKind,
  type EventPayloads,
  type Moment,
  type SessionModel,
} from '../src/index.js';

const START = 1_800_000_000_000;
const PAGE = 'http://localhost:5173/';

/** Events as they arrive: `seq` is the order of the calls, `at` when each happened, in ms after the page began. */
function recorder() {
  const events: CapybaraEvent[] = [];
  const add = <K extends EventKind>(at: number, kind: K, payload: EventPayloads[K], mono?: number) => {
    events.push({ seq: events.length + 1, ts: START + at, kind, payload, ...(mono !== undefined && { mono }) } as CapybaraEvent);
    return events.length;
  };
  return { events, add, model: (): SessionModel => applySessionEvents(emptySessionModel(), events) };
}

const lines = (moment: Moment | undefined) => moment?.items.map((item) => `${item.anchor ? 'this' : offsetText(item, moment)} ${item.label} ${item.title}${item.note ? ` · ${item.note}` : ''}`);

/** A press that dispatches, posts, is refused and logs, with what each part of the SDK sends late arriving late. */
function checkout() {
  const { add, model } = recorder();
  add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
  add(0, 'state.store', { store: { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true } });
  add(5_000, 'log', { level: 'info', source: 'console', args: ['Long before'] });
  add(10_014, 'network.request', { id: 'r1', initiator: 'fetch', method: 'POST', url: `${PAGE}api/orders`, headers: {} });
  const log = add(10_173, 'log', { level: 'error', source: 'console', args: ['Checkout failed'] });
  // The body's copy is read after the app has already acted on the answer.
  add(10_176, 'network.response', { id: 'r1', status: 401, statusText: 'Unauthorized', headers: {}, duration: 157.4 });
  const pending = add(10_010, 'state.change', { store: 'redux:1', rev: 1, cause: 'action', action: { type: 'submit/pending' }, ops: [{ op: 'set', path: ['checkout', 'status'], value: 'pending' }] });
  add(10_172, 'state.change', { store: 'redux:1', rev: 2, cause: 'action', action: { type: 'submit/rejected' }, ops: [] });
  add(11_000, 'perf.interaction', { id: 7, type: 'click', target: { selector: 'form > button#place', text: 'Place order' }, start: 10_004.6, duration: 96, inputDelay: 3, processing: 61, presentation: 32 }, 11_000);
  add(11_000, 'perf.render', { commits: [{ start: 10_032, duration: 12, components: [{ name: 'CheckoutForm', self: 9, total: 12, count: 1 }] }] }, 11_000);
  return { model: model(), log, pending };
}

describe('momentOf', () => {
  it('lists what led up to an error from every tab, in the order it happened rather than arrived', () => {
    const { model, log } = checkout();
    const moment = momentOf(model, { tab: 'logs', key: String(log) }, { pageUrl: PAGE });
    expect(lines(moment)).toEqual([
      '−169 ms click “Place order” · button#place · 96 ms to the next paint',
      '−163 ms action submit/pending · checkout.status · shop',
      '−159 ms request POST /api/orders · sent',
      '−141 ms render CheckoutForm · 12 ms',
      '−2 ms response POST /api/orders · 401 Unauthorized after 157 ms',
      '−1 ms action submit/rejected · shop',
      'this error Checkout failed',
    ]);
    expect(moment!.items.find((item) => item.label === 'response')).toMatchObject({ tone: 'error', ref: { tab: 'network', key: 'r1' } });
    expect(moment!.items.some((item) => item.during)).toBe(false);
  });

  it('tells what ran while an interaction or a request was under way, and what is about the same request', () => {
    const { model } = checkout();
    const press = momentOf(model, { tab: 'performance', list: 'interactions', key: '7' })!;
    expect(press).toMatchObject({ at: START + 10_004, end: START + 10_100 });
    expect(press.items.filter((item) => item.during).map((item) => item.label)).toEqual(['action', 'request', 'render']);

    const request = momentOf(model, { tab: 'network', key: 'r1' })!;
    expect(request.items.map(({ label, anchor, during, same }) => [label, anchor ?? during ?? false, same ?? false])).toEqual([
      ['click', false, false],
      ['action', false, false],
      ['request', true, false],
      ['render', true, false],
      ['response', true, true],
      ['action', false, false],
      ['error', false, false],
    ]);
  });

  it('dates an XHR by its headers, as its loadend comes after the handlers that used the answer', () => {
    const { add, model } = recorder();
    add(100, 'network.request', { id: 'x1', initiator: 'xhr', method: 'GET', url: `${PAGE}api/me`, headers: {} });
    const log = add(150, 'log', { level: 'log', source: 'console', args: ['Got me'] });
    add(400, 'network.response', { id: 'x1', status: 200, headers: {}, duration: 300, headersAt: 48 });
    expect(lines(momentOf(model(), { tab: 'logs', key: String(log) }, { pageUrl: PAGE }))).toEqual(['−50 ms request GET /api/me · 200 after 48 ms', 'this log Got me']);
  });

  it('dates page entries by the clocks they were sent with, which part while the computer sleeps', () => {
    const { add, model } = recorder();
    const slept = 600_000;
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START }, 0);
    const log = add(slept + 5_010, 'log', { level: 'error', source: 'console', args: ['After the nap'] });
    const press = { type: 'click', start: 5_000, duration: 40, inputDelay: 1, processing: 30, presentation: 9 };
    add(slept + 6_000, 'perf.interaction', { id: 1, ...press }, 6_000);
    const now = model();
    expect(epochOf(now.perf, now.perf.interactions[0]!)).toBe(START + slept + 5_000);
    expect(lines(momentOf(now, { tab: 'logs', key: String(log) }))?.[0]).toMatch(/^−10 ms click/);
    // An SDK that does not send its clock is dated by when the page began, as before.
    expect(epochOf(now.perf, { start: 5_000 })).toBe(START + 5_000);
  });

  it('says a busy socket in one line, and keeps what else happened between its messages apart', () => {
    const { add, model } = recorder();
    add(0, 'ws.connect', { id: 'w1', url: 'ws://localhost:5173/live' });
    for (let i = 0; i < 1_500; i++) add(10_000 + Math.floor(i / 3), 'ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: `{"n":${i}}` } });
    const log = add(10_700, 'log', { level: 'error', source: 'console', args: ['Boom'] });
    add(10_900, 'ws.message', { id: 'w1', direction: 'sent', data: { kind: 'text', text: '{"type":"stop"}' } });
    expect(lines(momentOf(model(), { tab: 'logs', key: String(log) }, { pageUrl: PAGE }))).toEqual([
      '−700 ms messages /live · 1500 messages over 499 ms',
      'this error Boom',
      '+200 ms message /live · sent {"type":"stop"}',
    ]);
  });

  it('joins what repeats, names renders after the longest, and never joins the anchor', () => {
    const { add, model } = recorder();
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    for (let i = 0; i < 5; i++) add(1_000 + i, 'log', { level: 'warn', source: 'console', args: ['Slow'] });
    const commit = (start: number, duration: number, name: string) => ({ start, duration, components: [{ name, self: duration, total: duration, count: 1 }] });
    add(2_000, 'perf.render', { commits: [commit(1_100, 2, 'Row'), commit(1_110, 30, 'Table'), commit(1_150, 3, 'Row')] });
    const log = add(1_200, 'log', { level: 'warn', source: 'console', args: ['Slow'] });
    add(1_201, 'log', { level: 'warn', source: 'console', args: ['Slow'] });
    const moment = momentOf(model(), { tab: 'logs', key: String(log) })!;
    expect(moment.items.map((item) => [item.label, item.title, item.count])).toEqual([
      ['warn', 'Slow', 5],
      ['render', 'Table', 3],
      ['warn', 'Slow', undefined],
      ['warn', 'Slow', undefined],
    ]);
    expect(moment.items[2]!.anchor).toBe(true);
  });

  it('keeps the lines nearest the anchor past the limit, and says how many it left out', () => {
    const { add, model } = recorder();
    for (let i = 0; i < 400; i++) add(i * 10, 'log', { level: 'log', source: 'console', args: [`Line ${i}`] });
    const moment = momentOf(model(), { at: START + 3_000 }, { before: 30_000, after: 30_000 })!;
    expect(moment.items).toHaveLength(200);
    expect(moment.omitted).toEqual({ before: 200, after: 0 });
    expect(moment.items.every((item) => Math.abs(item.at - moment.at) <= 1_000)).toBe(true);
    expect(momentText(moment).split('\n')[0]).toBe('… 200 earlier not shown');
  });

  it('dates a cached query by when it settled, and lists only the tabs asked for', () => {
    const { add, model } = recorder();
    add(0, 'state.store', { store: { id: 'tanstack-query:1', library: 'tanstack-query', label: 'QueryClient', via: 'client', actions: false } });
    const query = { key: '["user",1]', label: '["user",1]', kind: 'query' as const, status: 'error' as const, fetching: false, updatedAt: START + 950, error: 'Request failed with status code 404' };
    // The cache is sent in batches, up to a second after it changed.
    add(1_900, 'state.entries', { store: 'tanstack-query:1', upserts: [query], removed: [] });
    const log = add(1_000, 'log', { level: 'log', source: 'console', args: ['Here'] });
    const anchor = { tab: 'logs' as const, key: String(log) };
    expect(lines(momentOf(model(), anchor))).toEqual(['−50 ms query ["user",1] · error: Request failed with status code 404', 'this log Here']);
    expect(lines(momentOf(model(), anchor, { tabs: ['network'] }))).toEqual(['this log Here']);
    expect(lines(momentOf(model(), { tab: 'state', list: 'tanstack-query:1', key: '["user",1]' }))?.[0]).toMatch(/^this query/);
  });

  it('leaves out the dev server’s modules and hot reload, unless asked about one', () => {
    const { add, model } = recorder();
    const load = (id: string, url: string, resource: EventPayloads['network.request']['resource']) => {
      add(1_000, 'network.request', { id, initiator: 'other', method: 'GET', url, headers: {}, resource });
      add(1_005, 'network.response', { id, status: 200, headers: {}, duration: 4 });
    };
    load('doc', PAGE, 'document');
    load('client', `${PAGE}@vite/client`, 'script');
    load('app', `${PAGE}src/App.tsx`, 'script');
    add(1_010, 'ws.connect', { id: 'hmr', url: 'ws://localhost:3000/_next/hmr?id=1' });
    add(1_020, 'ws.message', { id: 'hmr', direction: 'received', data: { kind: 'text', text: '{"type":"sync"}' } });
    const log = add(1_030, 'log', { level: 'log', source: 'console', args: ['Up'] });
    expect(lines(momentOf(model(), { tab: 'logs', key: String(log) }, { pageUrl: PAGE }))).toEqual(['−30 ms request GET / · 200 after 4 ms', 'this log Up']);
    expect(lines(momentOf(model(), { tab: 'network', key: 'app' }, { pageUrl: PAGE }))).toContain('this request GET /src/App.tsx · sent');
  });

  it('is undefined for a row the session no longer has', () => {
    const { model } = checkout();
    expect(momentOf(model, { tab: 'network', key: 'gone' })).toBeUndefined();
    expect(momentOf(model, { tab: 'performance', list: 'interactions', key: '99' })).toBeUndefined();
    expect(hasRow(model, { tab: 'network', key: 'gone' })).toBe(false);
    expect(hasRow(model, { tab: 'network', key: 'r1' })).toBe(true);
    expect(hasRow(model, { tab: 'performance', list: 'interactions', key: '7' })).toBe(true);
  });

  it('writes a moment as aligned text, with the failures and what is certain marked', () => {
    const { model, pending } = checkout();
    const text = momentText(momentOf(model, { tab: 'network', key: 'r1' }, { pageUrl: PAGE })!, (item) => (item.ref.tab === 'state' ? `#${item.ref.key}` : undefined));
    expect(text.split('\n')).toEqual([
      ' −10 ms  click     “Place order” · button#place · 96 ms to the next paint',
      `  −4 ms  action    submit/pending · checkout.status · shop #${pending}`,
      '   this  request   POST /api/orders · sent',
      ' +18 ms  render    CheckoutForm · 12 ms [during]',
      '+157 ms  response  ✗ POST /api/orders · 401 Unauthorized after 157 ms [same request]',
      `+158 ms  action    submit/rejected · shop #${pending + 1}`,
      '+159 ms  error     Checkout failed',
    ]);
  });

  it('reads a full session quickly', () => {
    const { add, model } = recorder();
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    for (let i = 0; i < 2_000; i++) {
      add(i * 5, 'log', { level: 'log', source: 'console', args: [`Line ${i}`, { i }] });
      add(i * 5, 'network.request', { id: `r${i}`, initiator: 'fetch', method: 'GET', url: `${PAGE}api/${i}`, headers: {} });
      add(i * 5 + 3, 'network.response', { id: `r${i}`, status: 200, headers: {}, duration: 3 });
    }
    const full = model();
    const began = performance.now();
    for (let i = 0; i < 20; i++) momentOf(full, { at: START + 5_000 });
    // Far above the few ms it takes, to hold on a busy machine.
    expect((performance.now() - began) / 20).toBeLessThan(100);
  });
});

describe('requestOfResource', () => {
  it('finds the request a resource was, by its URL and when it began', () => {
    const { add, model } = recorder();
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    const url = `${PAGE}api/me`;
    for (const [id, at] of [['first', 1_000], ['second', 5_000]] as const) add(at, 'network.request', { id, initiator: 'fetch', method: 'GET', url, headers: {} });
    add(9_000, 'perf.resources', { entries: [{ url, type: 'fetch', start: 1_000.8, duration: 30 }, { url, type: 'fetch', start: 5_001, duration: 30 }, { url, type: 'fetch', start: 8_000, duration: 30 }] });
    const now = model();
    expect(now.perf.resources.map((resource) => requestOfResource(now, resource)?.id)).toEqual(['first', 'second', undefined]);
  });
});

describe('pageEventsOf', () => {
  /** A page that slept for ten minutes between two presses, an error and a state change after each. */
  function slept() {
    const { add, model } = recorder();
    const nap = 600_000;
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START }, 0);
    add(0, 'perf.navigation', { id: 0, type: 'navigate', url: PAGE, start: 0, timing: { responseEnd: 30, load: 100 } } as EventPayloads['perf.navigation'], 0);
    add(0, 'state.store', { store: { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true } });
    for (const [round, away] of [[0, 0], [1, nap]] as const) {
      const at = 1_000 + round * 1_000;
      add(away + at, 'perf.interaction', { id: round, type: 'click', start: at, duration: 40, inputDelay: 1, processing: 30, presentation: 9 }, at);
      add(away + at + 10, 'state.change', { store: 'redux:1', rev: round + 1, cause: 'action', action: { type: `press/${round}` }, ops: [] });
      add(away + at + 20, 'log', { level: 'error', source: 'console', args: [`Failed ${round}`] });
    }
    return model();
  }

  it('places errors and state changes in page time, after a sleep too', () => {
    const model = slept();
    const { errors, changes } = pageEventsOf(model);
    expect(errors.map(({ start, title }) => [start, title])).toEqual([[1_020, 'Failed 0'], [2_020, 'Failed 1']]);
    expect(changes.map(({ start, title, note }) => [start, title, note])).toEqual([[1_010, 'press/0', 'shop'], [2_010, 'press/1', 'shop']]);
    expect(pageClock(model.perf)(START + 602_050)).toBe(2_050);
    expect(pageEventsOf(applySessionEvents(emptySessionModel(), []))).toEqual({ errors: [], changes: [] });
  });

  it('gives them lanes of the timeline once there are any, and marks the requests that failed', () => {
    const { add, model } = recorder();
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    add(0, 'perf.navigation', { id: 0, type: 'navigate', url: PAGE, start: 0, timing: { responseEnd: 30, load: 100 } } as EventPayloads['perf.navigation']);
    const url = `${PAGE}api/pay`;
    add(200, 'network.request', { id: 'pay', initiator: 'fetch', method: 'POST', url, headers: {} });
    add(300, 'network.response', { id: 'pay', status: 401, headers: {}, duration: 90 });
    // The browser never timed this one: it is an error of its own.
    add(400, 'network.request', { id: 'cors', initiator: 'fetch', method: 'GET', url: 'http://localhost:4000/rewards', headers: {} });
    add(405, 'network.error', { id: 'cors', message: 'Failed to fetch', duration: 5 });
    add(900, 'perf.resources', { entries: [{ url, type: 'fetch', start: 201, duration: 90 }] });
    const session = model();
    const events = pageEventsOf(session, { pageUrl: PAGE });
    expect(events.errors).toMatchObject([{ start: 405, title: 'GET localhost:4000/rewards', note: 'Failed to fetch after 5 ms', ref: { tab: 'network', key: 'cors' } }]);

    const failed = (resource: (typeof session.perf.resources)[number]) => statusTone(requestOfResource(session, resource)!) === 'error';
    const timeline = timelineOf(session.perf, undefined, { to: 1_000, events, failed });
    expect(timeline.lanes.map((lane) => lane.kind)).toEqual(['document', 'resources', 'frames', 'shifts', 'interactions', 'commits', 'timings', 'errors']);
    expect(timeline.lanes.find((lane) => lane.kind === 'resources')!.items[0]).toMatchObject({ failed: true, count: 1 });
    expect(timeline.end).toBe(405);
    expect(timelineOf(session.perf, undefined).lanes.map((lane) => lane.kind)).not.toContain('errors');

    const { steps } = timelineSteps(session.perf, session.perf.navigations[0]!, { events, limit: 3 });
    expect(steps.filter((step) => step.kind === 'error')).toHaveLength(1);
  });
});

describe('what a worker of the page did', () => {
  const withWorker = () => {
    const { events, add, model } = recorder();
    const inWorker = () => Object.assign(events.at(-1)!, { thread: 'w1' });
    add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    add(10, 'thread.start', { id: 'w1', name: 'search', url: `${PAGE}search.js` });
    add(5_000, 'log', { level: 'log', source: 'console', args: ['Found 3'] });
    const log = inWorker().seq;
    add(5_000, 'log', { level: 'log', source: 'console', args: ['Found 3'] });
    add(5_010, 'perf.task', { start: 4_700, duration: 300, cause: 'message', handler: 'onRequest' }, 5_010);
    inWorker();
    add(5_020, 'network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: `${PAGE}api/index`, headers: {} });
    inWorker();
    return { events, add, model, log };
  };

  it('is part of a moment, by the name of the worker, and not folded with the same of the page', () => {
    const { model, log } = withWorker();
    expect(lines(momentOf(model(), { tab: 'logs', key: String(log) }, { pageUrl: PAGE }))).toEqual([
      '−300 ms worker task onRequest · 300 ms in the worker search',
      'this log Found 3 · in the worker search',
      '+0 ms log Found 3',
      '+20 ms request GET /api/index · no answer yet · in the worker search',
    ]);
  });

  it('is in the model by the worker, which says when it ended and that it is back', () => {
    const { add, model } = withWorker();
    expect(model().threads.w1).toEqual({ id: 'w1', name: 'search', url: `${PAGE}search.js`, started: START + 10 });
    expect([model().logs.map((entry) => entry.thread), model().network[0]!.thread, model().perf.tasks[0]!.thread]).toEqual([['w1', undefined], 'w1', 'w1']);
    add(6_000, 'thread.end', { id: 'w1' });
    add(6_000, 'thread.end', { id: 'never heard of' });
    expect(model().threads).toEqual({ w1: expect.objectContaining({ ended: START + 6_000 }) });
    add(7_000, 'thread.start', { id: 'w1', name: 'search', url: `${PAGE}search.js` });
    expect(model().threads.w1!.ended).toBeUndefined();
  });

  it('has a lane in the timeline once there is any', () => {
    const { model } = withWorker();
    const lane = timelineOf(model().perf, undefined).lanes.find((one) => one.kind === 'tasks');
    expect(lane?.items).toEqual([expect.objectContaining({ from: 4_700, to: 5_000, count: 1, weight: 300 })]);
    expect(timelineOf(checkout().model.perf, undefined).lanes.some((one) => one.kind === 'tasks')).toBe(false);
  });
});
