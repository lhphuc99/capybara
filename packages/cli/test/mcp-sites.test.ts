import type { LogEntry, NetworkEntry, SiteFrame, SiteInfo } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { filterLogs, logText } from '../src/mcp-logs.js';
import { requestDetail } from '../src/mcp-network.js';
import { redactor } from '../src/mcp-redact.js';
import { calledFromLines, siteSuffix } from '../src/mcp-sites.js';

const redact = redactor(true);
const frame = (file: string, line: number, extra: Partial<SiteFrame> = {}): SiteFrame => ({ file, line, column: 7, app: !file.includes('node_modules'), ...extra });
const AT = frame('src/cart/CartPage.tsx', 48, { name: 'addToCart' });
const SITE: SiteInfo = {
  id: 1,
  stack: 'raw',
  mapped: {
    id: 1,
    at: AT,
    frames: [
      AT,
      ...Array.from({ length: 3 }, (_, i) => frame('node_modules/react-dom/client.js', 10 + i, { name: `react${i}`, package: 'react-dom' })),
      frame('src/main.tsx', 3, { name: 'start', async: true }),
    ],
  },
};
const log: LogEntry = { seq: 7, ts: 0, level: 'log', source: 'console', args: ['added'], site: 1 };

describe('call sites in capybara mcp', () => {
  it('ends a log line with where it was logged, and reads the calls that led there in full', () => {
    expect(logText(log, redact, false, SITE)).toMatch(/^#7 \S+ LOG   added \(src\/cart\/CartPage\.tsx:48\)$/);
    expect(logText(log, redact, true, SITE).split('\n').slice(1)).toEqual([
      '    Called from addToCart (src/cart/CartPage.tsx:48:7)',
      '      at addToCart (src/cart/CartPage.tsx:48:7)',
      '      … 3 frames of react-dom',
      '      at async start (src/main.tsx:3:7)',
    ]);
  });

  it('finds logs by the file and function they were logged from', () => {
    const other: LogEntry = { ...log, seq: 8, args: ['other'], site: undefined };
    const siteOf = (entry: LogEntry) => (entry.site === 1 ? SITE : undefined);
    expect(filterLogs([log, other], { search: 'CartPage' }, redact, siteOf).map((entry) => entry.seq)).toEqual([7]);
    expect(filterLogs([log, other], { search: 'addToCart' }, redact, siteOf).map((entry) => entry.seq)).toEqual([7]);
  });

  it('says a request came through a package, an unmapped script, a skipped lookup, or nothing yet', () => {
    expect(siteSuffix({ id: 2, stack: '', mapped: { id: 2, via: 'axios', frames: [] } }, false, redact)).toBe(' (via axios)');
    const raw = frame('https://shop.test/app.js?token=abc123secret', 9, { raw: true, app: false });
    expect(siteSuffix({ id: 3, stack: '', mapped: { id: 3, frames: [raw] } }, false, redact)).toBe(' (/app.js:9, unmapped)');
    expect(siteSuffix(undefined, true, redact)).toBe(' (location skipped)');
    expect(siteSuffix({ id: 4, stack: 'raw' }, false, redact)).toBe('');
    // A script URL left unmapped goes through the redactor.
    expect(calledFromLines({ id: 3, stack: '', mapped: { id: 3, frames: [raw] } }, redact).join('\n')).not.toContain('abc123secret');
  });

  it('keeps a long chain of calls to a few lines', () => {
    const long: SiteInfo = { id: 5, stack: '', mapped: { id: 5, at: AT, frames: Array.from({ length: 12 }, (_, i) => frame(`src/f${i}.ts`, i + 1, { name: `f${i}` })) } };
    const lines = calledFromLines(long, redact);
    expect(lines).toHaveLength(10);
    expect(lines.at(-1)).toBe('  … 4 more');
  });

  it('puts where a request was made in what get_request reads', () => {
    const request: NetworkEntry = { id: 'r1', seq: 1, ts: 0, initiator: 'fetch', method: 'GET', url: 'https://api.test/cart', requestHeaders: {}, state: 'done', status: 200 };
    const text = requestDetail(request, redact, 'none', SITE);
    expect(text.split('\n').slice(0, 4)).toEqual([
      'GET https://api.test/cart',
      expect.stringMatching(/^Status: 200/),
      'Called from addToCart (src/cart/CartPage.tsx:48:7)',
      '  at addToCart (src/cart/CartPage.tsx:48:7)',
    ]);
  });
});
