import type { CapybaraEvent, EventKind, EventPayloads, ScriptPosition, SessionMeta, SourcePosition } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { readPerf } from '../src/mcp-history.js';
import { performanceText } from '../src/mcp-perf.js';
import { redactor } from '../src/mcp-redact.js';

let seq = 0;
const event = <K extends EventKind>(kind: K, payload: EventPayloads[K]) => ({ seq: ++seq, ts: 1_700_000_000_000 + seq, kind, payload }) as CapybaraEvent;

const meta: SessionMeta = {
  info: { id: 'shop', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.9.0' }, startedAt: 0, url: 'http://localhost:4173/', plugins: ['performance'] },
  connected: true,
  lastSeen: 0,
  eventCount: 0,
};

// What examples/web records as a production build (`vite build`): one bundle, minified names.
const BUNDLE = 'http://localhost:4173/assets/index-DD0ElSgU.js';
const production = () =>
  readPerf([
    event('perf.env', { source: 'sdk', build: 'production', entryTypes: ['event', 'largest-contentful-paint', 'layout-shift', 'long-animation-frame'], react: { version: '19.2.3', profiling: false } }),
    event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
    event('perf.interaction', { id: 1, type: 'click', target: { selector: 'button#slow-save', text: 'Slow click (300 ms)', component: 'Ba', handler: 'd' }, start: 4_660, duration: 640, inputDelay: 2, processing: 607, presentation: 31 }),
    event('perf.frame', {
      type: 'loaf',
      start: 4_659,
      duration: 644,
      blocking: 594,
      scripts: [
        { invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: BUNDLE, fn: 'cp', char: 311_206, start: 4_662, duration: 604 },
        { invoker: 'MessagePort.onmessage', invokerType: 'event-listener', url: BUNDLE, fn: 'E', char: 139_076, start: 5_270, duration: 20 },
      ],
    }),
    event('perf.frame', { type: 'loaf', start: 17_974, duration: 120, blocking: 70, scripts: [{ invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', url: BUNDLE, char: 324_016, start: 17_974, duration: 120 }] }),
  ]);

const MAPPED: Record<number, SourcePosition> = {
  311206: { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 15_263, column: 10, name: 'dispatchDiscreteEvent' },
  139076: { file: 'node_modules/scheduler/cjs/scheduler.production.js', line: 121, column: 10, name: 'performWorkUntilDeadline' },
  324016: { file: 'src/Performance.tsx', line: 92, column: 16 },
};
const locate = async (positions: ScriptPosition[]) => positions.map((position) => ('offset' in position ? (MAPPED[position.offset] ?? null) : null));

describe('get_performance on a production build', () => {
  it('leaves out names a minifier made, and says the bundle has them', async () => {
    const text = await performanceText(meta, production(), { section: 'summary', redact: redactor(true), locate: async (positions) => positions.map(() => null) });
    expect(text).toContain('A production build: its numbers are the real ones');
    expect(text).toContain('React render times need a development build of React.');
    expect(text).toContain('click on button#slow-save ("Slow click (300 ms)")  640 ms');
    expect(text).not.toMatch(/in Ba|handler d\b/);
    expect(text).toContain(`cp (minified name) 604 ms  DIV#root.onclick · ${BUNDLE}`);
  });

  it('names the package and the original function where the build serves source maps', async () => {
    const text = await performanceText(meta, production(), { section: 'frames', redact: redactor(true), locate });
    expect(text).toContain(
      'dispatchDiscreteEvent 604 ms  DIV#root.onclick · node_modules/react-dom/cjs/react-dom-client.production.js:15263:10 (React event dispatch: the handler and the render ran inside it)',
    );
    expect(text).toContain('performWorkUntilDeadline 20 ms  MessagePort.onmessage · node_modules/scheduler/cjs/scheduler.production.js:121:10 (package scheduler: React rendering it had queued)');
    expect(text).toContain('(anonymous) 120 ms  TimerHandler:setTimeout · src/Performance.tsx:92:16');
  });
});
