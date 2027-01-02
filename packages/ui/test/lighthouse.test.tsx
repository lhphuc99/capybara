// @vitest-environment happy-dom
import type { CapybaraEvent, LighthouseSummary, PerfRecordingPayload } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { receive } from '../src/store';
import { event, pageEvents, perfSession } from './perf-fixture';

const perfAction = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<unknown> => ({ id: 'r1' })));
vi.mock('../src/connection', async (original) => ({ ...(await original<typeof import('../src/connection')>()), perfAction, recordingUrl: (id: string, part = '') => `/recordings/${id}${part}` }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const text = (selector: string) => (container.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const find = (selector: string, label: string) => all(selector).find((element) => element.textContent?.includes(label));
const click = (element: Element | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const local = (extra: object = { lighthouse: true }) => act(() => receive({ t: 'init', server: { version: '0.12.0', port: 7357, addresses: [], edit: true, record: true, ...extra } as never, sessions: [], baselines: {} } as never));
const recording = (payload: Partial<PerfRecordingPayload>) => event('perf.recording', { id: 'r1', kind: 'lighthouse', state: 'done', startedAt: 1_700_000_000_000, ...payload });
async function render(events: CapybaraEvent[]) {
  await act(async () => root.render(<PerformancePanel session={perfSession([...pageEvents(), ...events].map((one, index) => ({ ...one, seq: index + 1 })), {}, true)} />));
  if (find('.pf-subbar .tab', 'Recordings')?.getAttribute('aria-selected') !== 'true') await click(find('.pf-subbar .tab', 'Recordings'));
}
const SUMMARY: LighthouseSummary = {
  version: '13.9.1',
  device: 'mobile',
  url: 'http://localhost:5173/cart',
  scores: [
    { id: 'performance', title: 'Performance', score: 93, before: 71 },
    { id: 'accessibility', title: 'Accessibility', score: 33, before: 40 },
    { id: 'seo', title: 'SEO', score: null },
  ],
  metrics: [
    { id: 'LCP', title: 'Largest Contentful Paint', text: '2.6 s', value: 2_600, score: 60, before: 4_000 },
    { id: 'CLS', title: 'Cumulative Layout Shift', text: '0', value: 0, score: 100, before: 0.004 },
  ],
  findings: [
    { id: 'a', category: 'performance', title: 'Reduce unused JavaScript', description: 'Less is faster.', display: 'Est savings of 45 KiB', savedBytes: 46_080, items: [{ text: 'http://localhost:5173/app.js', wastedBytes: 46_080 }] },
    { id: 'b', category: 'accessibility', title: 'Buttons do not have an accessible name', description: '', items: [{ text: 'body > button', detail: '<button>' }], count: 9 },
  ],
  passed: 40,
  beforeAt: 1_700_000_000_000,
};

beforeEach(() => {
  localStorage.clear();
  perfAction.mockReset().mockResolvedValue({ id: 'r1' });
  local();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('running Lighthouse', () => {
  it('is there for a page that is not read through Chrome, where the rest is not', async () => {
    await render([]);
    expect(all('.pf-rec-new .pf-seg button').map((one) => one.textContent)).toEqual(['Lighthouse']);
    expect(text('.pf-rec-new')).toContain('open it through Chrome to measure it signed in');
    expect(text('.pf-rec-new .callout')).toContain('npx capybara-devtools --chrome');
    await click(find('button', 'Run Lighthouse'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'lighthouse', url: expect.stringMatching(/^http:\/\/localhost:5173\//), device: 'mobile' });
  });

  it('measures a page read through Chrome signed in, unless told not to', async () => {
    await render([event('perf.env', { source: 'chrome', controls: ['trace'] as never })]);
    await click(find('.pf-seg button', 'Lighthouse'));
    expect(container.querySelector('.pf-rec-new .callout')).toBeNull();
    await click(find('button', 'Run Lighthouse'));
    expect(perfAction.mock.calls.at(-1)![1]).toMatchObject({ signedIn: true });
    await click(container.querySelector('.lh-form input[type=checkbox]')!);
    await click(find('button', 'Run Lighthouse'));
    expect(perfAction.mock.calls.at(-1)![1]).not.toHaveProperty('signedIn');
  });

  it('says what it would download, and does so only at a yes', async () => {
    perfAction.mockResolvedValueOnce({ install: { version: '13.9.1', packages: 71, download: 15_500_000, disk: 66_000_000, folder: '/data/tools/lighthouse-13.9.1' } });
    await render([]);
    await click(find('button', 'Run Lighthouse'));
    expect(text('.lh-form .callout')).toMatch(/71 packages, 14\.8 MB to download and 62\.9 MB on disk.*\/data\/tools\/lighthouse-13\.9\.1/);
    await click(find('.lh-form button', 'Not now'));
    expect(container.querySelector('.lh-form .callout')).toBeNull();
    expect(perfAction).toHaveBeenCalledTimes(1);
    perfAction.mockResolvedValueOnce({ install: { version: '13.9.1', packages: 71, download: 1, disk: 1, folder: '/x' } });
    await click(find('button', 'Run Lighthouse'));
    await click(find('.lh-form button', 'Download and run'));
    expect(perfAction.mock.calls.at(-1)![1]).toMatchObject({ install: true });
    expect(container.querySelector('.lh-form .callout')).toBeNull();
  });

  it('tells of its progress, and can be stopped', async () => {
    await render([recording({ state: 'recording', progress: 0.4 })]);
    expect(text('.pf-rec-running')).toContain('Getting Lighthouse from npm');
    await render([recording({ state: 'recording' })]);
    expect(text('.pf-rec-running')).toContain('loading and measuring the page');
    await click(find('.pf-rec-running button', 'Stop'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'stop', id: 'r1' });
  });

  it('is not offered where Capybara has no browser for it, nor to another computer', async () => {
    local({});
    await render([]);
    expect(all('.pf-rec-new')).toEqual([]);
    expect(text('.pf-rec')).toContain('--chrome');
  });
});

describe('what Lighthouse found', () => {
  it('opens by itself for who ran it, with the scores, what changed and what to fix', async () => {
    await render([]);
    await click(find('button', 'Run Lighthouse'));
    await render([event('perf.env', { source: 'sdk', build: 'production' }), recording({ lighthouse: SUMMARY, size: 640_000, file: 'x.html' })]);
    expect(all('.lh-score').map((one) => one.textContent)).toEqual(['93Performance▲ 22', '33Accessibility▼ 7', '–SEO']);
    expect(all('.lh-gauge').map((one) => one.getAttribute('class'))).toEqual(['lh-gauge tone-ok', 'lh-gauge tone-error', 'lh-gauge']);
    // What two runs differ by anyway is no change.
    expect(all('.lh-metrics dd').map((one) => one.textContent)).toEqual(['2.6 s▼ 1.4 s', '0']);
    expect(all('.lh-finding summary').map((one) => one.textContent)).toEqual(['Reduce unused JavaScriptsaves 45.0 KB', 'Buttons do not have an accessible name']);
    expect(text('.lh')).toContain('and 8 more, in the full report');
    expect(find('.lh a', 'Open the full report')!.getAttribute('href')).toBe('/recordings/r1/report');
    expect(text('.lh')).not.toContain('production build');
    await click(find('button', '← All recordings'));
    expect(text('.pf-rec-sum')).toBe('mobile · Performance 93 · Accessibility 33 · SEO –');
  });

  it('warns that a dev server’s performance score is not the one that counts', async () => {
    await render([event('perf.env', { source: 'sdk', build: 'development' }), recording({ lighthouse: SUMMARY })]);
    await click(find('.pf-rec-open', 'Lighthouse'));
    expect(text('.lh .callout')).toContain('run it on a production build');
  });
});
