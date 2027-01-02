import { emptyPerfSlice, type SessionInfo } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { parseServerTiming, timingSteps, timingSummary } from '../src/panels/network/TimingTab';
import { movement } from '../src/panels/performance/Shifts';
import {
  axisTicks,
  formatMetric,
  formatMs,
  formatScore,
  isInlineHandler,
  labelShift,
  metricCause,
  perfAvailability,
  perfBadge,
  readableName,
  resourceParts,
  selectorLabel,
  targetLabel,
  tickLabel,
} from '../src/perf';
import { pageEvents, perfSession } from './perf-fixture';

const web = (info: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 'w',
  appName: 'Shop',
  platform: 'web',
  sdk: { name: '@capybara-devtools/web', version: '0.9.0' },
  startedAt: 0,
  plugins: ['console', 'network', 'performance'],
  ...info,
});

describe('performance numbers', () => {
  it('reads durations in ms below a second and in seconds above, and keeps small scores from reading as 0', () => {
    expect(formatMs(0.42)).toBe('0.4 ms');
    expect(formatMs(18.4)).toBe('18 ms');
    expect(formatMs(2_880)).toBe('2.88 s');
    expect(formatMs(2_500)).toBe('2.5 s');
    expect(formatMs(4_000)).toBe('4 s');
    expect(formatMs(undefined)).toBe('—');
    expect(formatMetric('CLS', 0.1234)).toBe('0.12');
    expect(formatScore(0.0042)).toBe('0.004');
    expect(formatScore(0.0004)).toBe('<0.001');
    expect(formatMetric('LCP', 2_690)).toBe('2.69 s');
  });

  it('labels axis ticks with the decimals their step needs, and keeps labels at the ends inside the axis', () => {
    expect(axisTicks(1_000)).toEqual([0, 250, 500, 750, 1_000]);
    expect(axisTicks(2_612)).toEqual([0, 1_000, 2_000]);
    expect(tickLabel(0.25, 0.25)).toBe('0.25 ms');
    expect(tickLabel(500, 250)).toBe('500 ms');
    expect(tickLabel(0, 250)).toBe('0');
    expect([labelShift(0), labelShift(0.5), labelShift(0.95)]).toEqual(['none', undefined, 'translateX(-100%)']);
  });
});

describe('element labels', () => {
  it('names an element by its id, else its label, else its class, else the end of its selector', () => {
    expect(targetLabel({ selector: 'button#slow-save', text: 'Slow click' })).toBe('button#slow-save');
    expect(targetLabel({ selector: 'section.perf:nth-of-type(8) > div.grid > button:nth-of-type(3)', text: 'Insert a banner' })).toBe('button “Insert a banner”');
    expect(targetLabel({ selector: 'div.grid > label.perf-toggle > input', text: 'Fast version' })).toBe('input “Fast version”');
    expect(targetLabel({ selector: 'section.lab > div.product-card:nth-of-type(2)' })).toBe('div.product-card');
    expect(targetLabel({ selector: 'nav.top > a.nav-link:nth-of-type(3)', text: 'Cart' })).toBe('link “Cart”');
    expect(targetLabel({ selector: 'ul.list > li:nth-of-type(4)' })).toBe('ul.list > li:nth-of-type(4)');
    expect(targetLabel(undefined)).toBe('an element no longer on the page');
    expect(selectorLabel('div#root > main.page > img.perf-hero')).toBe('img.perf-hero');
  });

  it('tells a handler written inline, named after its prop, from one with a name of its own', () => {
    expect([isInlineHandler('onClick'), isInlineHandler('onChange'), isInlineHandler('onSlowSave'), isInlineHandler('save')]).toEqual([true, true, false, false]);
    expect([readableName('d', true), readableName('d', false), readableName('onClick', true), readableName(undefined, true)]).toEqual([undefined, 'd', 'onClick', undefined]);
  });

  it('says how a shifted element moved, in pixels', () => {
    expect(movement([0, 300, 900, 4_000], [0, 420, 900, 4_000])).toBe('moved down 120 px');
    expect(movement([0, 800, 600, 40], [132, 61, 600, 0])).toBe('moved up 739 px and right 132 px, now 40 px shorter');
    expect(movement(undefined, [0, 0, 10, 10])).toBe('came into view');
    expect(movement([0, 0, 10, 10], [0, 0, 10, 10])).toBe('moved less than a pixel');
  });
});

describe('the Performance tab badge and availability', () => {
  it('counts poor metrics of the latest navigation in red, else interactions of 200 ms or more', () => {
    const slice = perfSession(pageEvents()).perf;
    expect(perfBadge(slice)).toEqual({ total: 2, alerts: 1 });
    expect(perfBadge(emptyPerfSlice())).toEqual({ total: 0, alerts: 0 });
  });

  it('tells an outdated SDK from performance turned off, and native apps from pages still loading', () => {
    const empty = emptyPerfSlice();
    expect(perfAvailability(web(), perfSession(pageEvents()).perf, '0.9.0')).toBe('ready');
    expect(perfAvailability(web(), empty, '0.9.0')).toBe('waiting');
    expect(perfAvailability(web({ sdk: { name: '@capybara-devtools/web', version: '0.8.0' }, plugins: ['console'] }), empty, '0.9.0')).toBe('old-sdk');
    expect(perfAvailability(web({ plugins: ['console'] }), empty, '0.9.0')).toBe('off');
    // A checkout of Capybara itself, where every package still has the last release's version.
    expect(perfAvailability(web({ sdk: { name: '@capybara-devtools/web', version: '0.8.0' }, plugins: ['console'] }), empty, '0.8.0')).toBe('off');
    expect(perfAvailability(web({ platform: 'ios', sdk: { name: 'metro', version: '0' }, plugins: undefined }), empty, '0.9.0')).toBe('waiting');
    expect(perfAvailability(web({ platform: 'ios', sdk: { name: '@capybara-devtools/react-native', version: '0.11.0' }, plugins: ['console'] }), empty, '0.12.0')).toBe('react-native');
    expect(perfAvailability(web({ platform: 'android', sdk: { name: 'dart-vm-service', version: '0.6.0' } }), empty, '0.9.0')).toBe('flutter');
    // One that draws well has nothing late to list, and can still be watched and recorded, also once cleared.
    const flutter = { ...empty, env: { flutter: { seq: 1, ts: 1, source: 'flutter' as const, build: 'development' as const, controls: ['monitor' as const, 'profile' as const] } } };
    expect(perfAvailability(web({ platform: 'android', sdk: { name: 'dart-vm-service', version: '0.6.0' } }), flutter, '0.9.0')).toBe('ready');
  });

  it('says what each metric points at, under its value', () => {
    const metrics = perfSession(pageEvents()).perf.navigations[0]!.metrics;
    expect(metricCause(metrics.LCP!)).toBe('img.perf-hero · loading took 2.83 s');
    expect(metricCause(metrics.INP!)).toBe('button#slow-save · processing 924 ms');
    expect(metricCause(metrics.CLS!)).toBe('ul.perf-list · largest 0.12');
    expect(metricCause(metrics.TTFB!)).toBe('server 17 ms · connection 0 ms');
  });
});

describe('request timing', () => {
  it('draws TLS at the end of connecting, and says when a connection was reused', () => {
    const fresh = timingSteps({ queued: 3, dns: 18, connect: 67, tls: 36, waiting: 486, download: 74, total: 648 });
    expect(fresh.steps.map((step) => [step.label, step.start, step.duration])).toEqual([
      ['Queueing', 0, 3],
      ['DNS lookup', 3, 18],
      ['Initial connection', 21, 67],
      ['TLS', 52, 36],
      ['Waiting for server', 88, 486],
      ['Content download', 574, 74],
    ]);
    expect(fresh.reused).toBe(false);
    expect(timingSteps({ queued: 0.2, waiting: 0.6, download: 0.2, total: 1 }).reused).toBe(true);
  });

  it('reads the Server-Timing header and names its longest metric when the server took the time', () => {
    const metrics = parseServerTiming('db;dur=402;desc="products query, by tag", render;dur=61, cache;desc=hit');
    expect(metrics).toEqual([
      { name: 'db', dur: 402, desc: 'products query, by tag' },
      { name: 'render', dur: 61 },
      { name: 'cache', desc: 'hit' },
    ]);
    const summary = timingSummary({ queued: 3, dns: 18, connect: 67, waiting: 486, download: 74, total: 648 }, 'api.example.dev', metrics);
    expect(summary.title).toBe('Waiting for the server: 486 ms of 648 ms');
    expect(summary.text).toContain('products query, by tag took 402 ms');
  });

  it('tells a service worker that answered from a server, and the time it took to start', () => {
    const answered = { queued: 1, dns: 0, connect: 0, waiting: 160, download: 1, total: 170, cached: true, worker: 8 };
    expect(timingSteps(answered).steps.map((step) => [step.label, step.start, step.duration])).toEqual([
      ['Queueing', 0, 1],
      ['Starting service worker', 1, 8],
      ['Waiting for service worker', 9, 160],
      ['Content download', 169, 1],
    ]);
    expect(timingSummary(answered, 'localhost', [])).toMatchObject({ title: 'Waiting for the service worker: 160 ms of 170 ms', text: expect.stringContaining('service worker answered it') });
    const passed = { ...answered, cached: false, worker: 400, total: 562 };
    expect(timingSteps(passed).steps.map((step) => step.label)).toContain('Waiting for server');
    expect(timingSummary(passed, 'localhost', []).title).toBe('Starting the service worker: 400 ms of 562 ms');
    expect(resourceParts({ duration: 180, waiting: 160, download: 2, worker: 8 }).map((part) => [part.label, part.value]).slice(0, 2)).toEqual([
      ['Queued', 10],
      ['Service worker', 8],
    ]);
  });

  it('splits a resource into its steps, or one bar when the browser hid them', () => {
    expect(resourceParts({ duration: 100, dns: 5, connect: 20, tls: 10, waiting: 50, download: 20 }).map((part) => [part.label, part.value])).toEqual([
      ['Queued', 5],
      ['DNS', 5],
      ['Connect', 10],
      ['TLS', 10],
      ['Waiting', 50],
      ['Download', 20],
    ]);
    expect(resourceParts({ duration: 80 })).toEqual([{ label: 'Total', value: 80, color: 'n' }]);
  });
});
