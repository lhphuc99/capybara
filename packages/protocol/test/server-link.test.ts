import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  emptySessionModel,
  handlerLabel,
  momentOf,
  originalOf,
  serverSessions,
  serverSide,
  serverSideOfNavigation,
  serverTimingId,
  serves,
  type CapybaraEvent,
  type EventKind,
  type EventPayloads,
  type NetworkEntry,
  type ServerSession,
  type SessionModel,
} from '../src/index.js';

const START = 1_800_000_000_000;
const APP = 'http://localhost:3000';

function session(id: string, info: object = {}) {
  const events: CapybaraEvent[] = [];
  const add = <K extends EventKind>(at: number, kind: K, payload: EventPayloads[K]) => {
    events.push({ seq: events.length + 1, ts: START + at, kind, payload } as CapybaraEvent);
    return events.length;
  };
  const model = (): SessionModel & ServerSession => ({
    ...applySessionEvents(emptySessionModel(), events),
    meta: { info: { id, appName: 'Shop', platform: 'web', sdk: { name: 't', version: '0' }, startedAt: START, ...info } },
  });
  return { add, model };
}

const server = (id = 'server', info: object = {}) => session(id, { platform: 'node', serves: [APP], ...info });
const ask = (id: string, url: string, more: object = {}) => ({ id, initiator: 'other' as const, method: 'GET', url: `${APP}${url}`, headers: {}, incoming: true as const, ...more });
const find = (model: SessionModel, id: string) => model.network.find((entry) => entry.id === id)!;
const tagged = (id: string) => ({ 'Server-Timing': `db;dur=5, capy;desc="${id}"` });

describe('serverTimingId', () => {
  it('finds the id among the app’s metrics, and the outermost server’s of several', () => {
    expect(serverTimingId(tagged('s1'))).toBe('s1');
    expect(serverTimingId({ 'server-timing': 'capy;desc="s1", edge, capy;desc="s2"' })).toBe('s2');
    expect(serverTimingId({ 'server-timing': 'capybara;desc="x", db;desc="capy;desc=s1"' })).toBeUndefined();
    expect(serverTimingId({ other: 'x' })).toBeUndefined();
    expect(serverTimingId(undefined)).toBeUndefined();
  });
});

describe('serverSide', () => {
  it('pairs requests made at once to the same address by the id of each answer', () => {
    const page = session('page');
    const node = server();
    for (let n = 0; n < 20; n++) page.add(n % 3, 'network.request', { id: `p${n}`, initiator: 'fetch', method: 'GET', url: `${APP}/api/stock`, headers: {} });
    for (let n = 19; n >= 0; n--) node.add(5, 'network.request', ask(`s${n}`, '/api/stock'));
    for (let n = 0; n < 20; n++) page.add(30, 'network.response', { id: `p${n}`, status: 200, headers: tagged(`s${n}`), duration: 25 });
    for (let n = 0; n < 20; n++) expect(serverSide(find(page.model(), `p${n}`), [node.model()])).toMatchObject({ session: 'server', incoming: { id: `s${n}` } });
  });

  it('lists what the server logged and asked for it, in order, and for nothing else', () => {
    const page = session('page');
    const node = server();
    page.add(0, 'network.request', { id: 'p', initiator: 'fetch', method: 'GET', url: `${APP}/cart`, headers: {} });
    page.add(40, 'network.response', { id: 'p', status: 200, headers: tagged('s'), duration: 40 });
    node.add(2, 'network.request', ask('s', '/cart'));
    node.add(3, 'log', { level: 'log', source: 'console', args: ['for another'], during: 's0' });
    node.add(4, 'log', { level: 'log', source: 'console', args: ['begin'], during: 's' });
    node.add(5, 'network.request', { id: 'out', initiator: 'fetch', method: 'GET', url: 'http://stock/', headers: {}, during: 's' });
    node.add(9, 'log', { level: 'error', source: 'console', args: ['end'], during: 's' });
    const side = serverSide(find(page.model(), 'p'), [node.model()])!;
    expect(side.work.map(({ log, request }) => log?.args[0] ?? request?.id)).toEqual(['begin', 'out', 'end']);
    expect(side.approximate).toBeUndefined();
  });

  it('follows a server’s own request to the server it asked', () => {
    const node = server();
    node.add(0, 'network.request', ask('s', '/cart'));
    node.add(1, 'network.request', { id: 'out', initiator: 'fetch', method: 'GET', url: `${APP}/api/stock`, headers: {}, during: 's' });
    node.add(2, 'network.request', ask('s2', '/api/stock'));
    node.add(3, 'network.response', { id: 'out', status: 200, headers: tagged('s2'), duration: 2 });
    expect(serverSide(find(node.model(), 'out'), [node.model()])?.incoming.id).toBe('s2');
    expect(serverSide(find(node.model(), 's'), [node.model()])).toBeUndefined();
  });

  it('takes the id Next.js gives a request while there is no answer yet', () => {
    const page = session('page');
    const node = server();
    for (const n of [1, 2]) page.add(0, 'network.request', { id: `p${n}`, initiator: 'fetch', method: 'POST', url: `${APP}/shop`, headers: { 'X-NextJS-Request-Id': `n${n}` } });
    for (const n of [2, 1]) node.add(3, 'network.request', ask(`s${n}`, '/shop', { method: 'POST', linkId: `n${n}` }));
    for (const n of [1, 2]) {
      const side = serverSide(find(page.model(), `p${n}`), [node.model()]);
      expect(side?.incoming.id).toBe(`s${n}`);
      expect(side?.approximate).toBeUndefined();
    }
  });

  it('goes by address and time where there is no id, says so, and only if one request fits', () => {
    const page = session('page');
    const node = server();
    const one = (id: string, at: number, url: string) => {
      page.add(at, 'network.request', { id, initiator: 'fetch', method: 'GET', url: `${APP}${url}`, headers: {} });
      page.add(at + 20, 'network.response', { id, status: 200, headers: {}, duration: 20 });
    };
    one('p1', 0, '/once');
    node.add(4, 'network.request', ask('s1', '/once'));
    node.add(900, 'network.request', ask('later', '/once'));
    one('p2', 100, '/twice?x=1');
    node.add(104, 'network.request', ask('s2', '/twice?x=1'));
    node.add(105, 'network.request', ask('s3', '/twice?x=1'));
    one('p3', 200, '/twice?x=2');
    const model = page.model();
    expect(serverSide(find(model, 'p1'), [node.model()])).toMatchObject({ incoming: { id: 's1' }, approximate: true });
    expect(serverSide(find(model, 'p2'), [node.model()])).toBeUndefined();
    expect(serverSide(find(model, 'p3'), [node.model()])).toBeUndefined();
    // Another server that is not the one the page asked.
    expect(serverSide(find(model, 'p1'), [{ ...node.model(), meta: server('b', { serves: ['http://localhost:4000'] }).model().meta }])).toBeUndefined();
  });

  it('never gives another request’s when the answer names one that is gone', () => {
    const page = session('page');
    const node = server();
    page.add(0, 'network.request', { id: 'p', initiator: 'fetch', method: 'GET', url: `${APP}/cart`, headers: {} });
    page.add(9, 'network.response', { id: 'p', status: 200, headers: tagged('cleared'), duration: 9 });
    node.add(1, 'network.request', ask('s', '/cart'));
    expect(serverSide(find(page.model(), 'p'), [node.model()])).toBeUndefined();
  });
});

it('serverSideOfNavigation finds a page load’s document by its id only', () => {
  const node = server();
  node.add(0, 'network.request', ask('s', '/shop'));
  expect(serverSideOfNavigation({ serverId: 's' }, [node.model()])?.incoming.url).toBe(`${APP}/shop`);
  expect(serverSideOfNavigation({ serverId: 'x' }, [node.model()])).toBeUndefined();
  expect(serverSideOfNavigation({}, [node.model()])).toBeUndefined();
});

describe('the sessions', () => {
  it('a server serves the pages of its origins', () => {
    const [old, recent, page] = [server('old'), server('new', { startedAt: START + 5 }), session('page', { url: `${APP}/cart?x=1` })].map((one) => one.model());
    expect(serverSessions([old!, page!, recent!]).map((one) => one.meta.info.id)).toEqual(['new', 'old']);
    expect(serves(old!.meta.info, page!.meta.info)).toBe(true);
    expect(serves(old!.meta.info, { platform: 'web', url: 'http://localhost:30001/' })).toBe(false);
    expect(serves(old!.meta.info, old!.meta.info)).toBe(false);
    expect(serves({ platform: 'node' }, page!.meta.info)).toBe(false);
  });
});

describe('originalOf', () => {
  it('finds the server’s log React repeated, the nearest of the same', () => {
    const page = session('page');
    const node = server();
    node.add(0, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: 3 }], during: 's1' });
    node.add(5_000, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: 3 }], during: 's2' });
    node.add(5_001, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: 4 }], during: 's2' });
    page.add(5_100, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: 3 }], env: 'Server' });
    page.add(5_100, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: 3 }] });
    const [replayed, own] = page.model().logs;
    expect(originalOf(replayed!, [node.model()])).toMatchObject({ session: 'server', log: { during: 's2', args: ['Stock read', { left: 3 }] } });
    expect(originalOf(own!, [node.model()])).toBeUndefined();
    node.add(6_000, 'log', { level: 'log', source: 'console', args: ['Stock read', { left: { $t: 'undefined' }, sku: 'gone' }], during: 's3' });
    page.add(6_050, 'log', { level: 'log', source: 'console', args: ['Stock read', { sku: 'gone' }], env: 'Server' });
    expect(originalOf(page.model().logs.at(-1)!, [node.model()])?.log.during).toBe('s3');
  });
});

it('names what answered', () => {
  const label = (handler: NetworkEntry['handler']) => handlerLabel({ handler });
  expect(label({ kind: 'action', name: 'reserve', route: '/shop' })).toBe('server action reserve');
  expect(label({ kind: 'action', route: '/shop' })).toBe('server action /shop');
  expect(label({ kind: 'page', route: '/shop/[id]' })).toBe('page /shop/[id]');
  expect(label({ kind: 'rsc' })).toBe('RSC payload');
  expect(label({ kind: 'other' })).toBeUndefined();
  expect(label(undefined)).toBeUndefined();
});

describe('momentOf with the server', () => {
  const press = () => {
    const page = session('page', { url: `${APP}/shop` });
    const node = server();
    page.add(0, 'perf.env', { source: 'sdk', timeOrigin: START });
    page.add(0, 'perf.navigation', { id: 1, type: 'navigate', url: `${APP}/shop`, start: 0, serverId: 's0' });
    node.add(1, 'network.request', ask('s0', '/shop'));
    node.add(2, 'log', { level: 'log', source: 'console', args: ['Rendering'], during: 's0' });
    page.add(299, 'log', { level: 'log', source: 'console', args: ['pressed'] });
    page.add(300, 'network.request', { id: 'p', initiator: 'fetch', method: 'POST', url: `${APP}/shop`, headers: {} });
    node.add(304, 'network.request', ask('s1', '/shop', { method: 'POST' }));
    node.add(305, 'log', { level: 'log', source: 'console', args: ['pressed'], during: 's1' });
    node.add(306, 'network.request', { id: 'out', initiator: 'fetch', method: 'GET', url: 'http://stock/a', headers: {}, during: 's1' });
    node.add(336, 'network.response', { id: 'out', status: 404, headers: {}, duration: 30 });
    node.add(336, 'network.server', { id: 'out', cache: { status: 'skip' } });
    page.add(340, 'network.response', { id: 'p', status: 200, headers: tagged('s1'), duration: 40 });
    return { page: page.model(), node: node.model() };
  };

  it('puts what the server did in its place among what the page did', () => {
    const { page, node } = press();
    const moment = momentOf(page, { tab: 'network', key: 'p' }, { servers: [node], pageUrl: `${APP}/shop` })!;
    expect(moment.items.map((item) => [item.server ?? 'page', item.label, item.title, item.same === true])).toEqual([
      ['page', 'page load', '/shop', false],
      ['server', 'log', 'Rendering', false],
      ['page', 'log', 'pressed', false],
      ['page', 'request', 'POST /shop', false],
      ['server', 'log', 'pressed', true],
      ['server', 'request', 'GET stock/a', true],
      ['page', 'response', 'POST /shop', true],
    ]);
    expect(moment.items[5]).toMatchObject({ note: '404 after 30 ms, cache skip', tone: 'error', ref: { key: 'out' } });
    expect(momentOf(page, { tab: 'network', key: 'p' }, { servers: [node], tabs: ['logs'] })!.items.filter((item) => item.server).map((item) => item.ref.tab)).toEqual(['logs', 'logs']);
  });

  it('in the server’s own session, tells what was done for the same request', () => {
    const { node } = press();
    const log = node.logs.find((one) => one.during === 's1')!;
    const moment = momentOf(node, { tab: 'logs', key: String(log.seq) })!;
    expect(moment.items.filter((item) => item.same).map((item) => item.title)).toEqual(['POST localhost:3000/shop', 'GET stock/a']);
  });
});
