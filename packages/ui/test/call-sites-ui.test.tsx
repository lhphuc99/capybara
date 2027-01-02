// @vitest-environment happy-dom
import { emptyPerfSlice, type CodeSiteMappedPayload, type LogEntry, type SiteFrame, type SiteInfo } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonTree } from '../src/components/JsonTree';
import { SessionIdContext } from '../src/components/JsStack';
import { LogsPanel } from '../src/panels/LogsPanel';
import { RequestDetail } from '../src/panels/network/RequestDetail';
import { receive, type NetworkEntry, type SessionState } from '../src/store';

const { editSource } = vi.hoisted(() => ({ editSource: vi.fn(async (..._args: unknown[]): Promise<void> => undefined) }));
vi.mock('../src/connection', () => ({ send: vi.fn(), editSource }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const frame = (file: string, line: number, extra: Partial<SiteFrame> = {}): SiteFrame => ({ file, line, column: 7, app: !file.startsWith('node_modules'), ...extra });
const AT = frame('src/cart/CartPage.tsx', 48, { name: 'addToCart' });
const mapped = (id: number, payload: Partial<CodeSiteMappedPayload>): SiteInfo => ({ id, stack: 'raw', mapped: { id, frames: [], ...payload } });

const SITES: SiteInfo[] = [
  mapped(1, {
    at: AT,
    frames: [
      frame('node_modules/@capybara-devtools/core/dist/x.js', 1, { package: '@capybara-devtools/core' }),
      AT,
      frame('node_modules/react-dom/client.js', 10, { name: 'commit', package: 'react-dom' }),
      frame('node_modules/react-dom/client.js', 11, { name: 'flush', package: 'react-dom' }),
      frame('src/main.tsx', 3, { name: 'start' }),
    ],
  }),
  mapped(2, { via: 'axios', frames: [frame('node_modules/axios/lib/xhr.js', 9, { package: 'axios' })] }),
  { id: 3, stack: '    at save (http://localhost:5173/src/save.ts:2:1)' },
];

const log = (seq: number, text: string, extra: Partial<LogEntry> = {}): LogEntry => ({ seq, ts: seq, level: 'log', source: 'console', args: [text], ...extra });
const LOGS = [
  log(1, 'added', { site: 1 }),
  log(2, 'sent through axios', { site: 2 }),
  log(3, 'still mapping', { site: 3 }),
  log(4, 'too busy', { siteSkipped: true }),
  log(5, 'no site'),
];

function session(): SessionState {
  return {
    meta: { info: { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.11.0' }, startedAt: 0 }, connected: true, lastSeen: 0, eventCount: 5 },
    loaded: true,
    lastSeq: 5,
    logs: LOGS,
    network: [],
    storageVersions: {},
    state: {} as SessionState['state'],
    perf: emptyPerfSlice(),
    sites: new Map(SITES.map((site) => [site.id, site])),
    threads: {},
  };
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('log-list') ? 400 : 25;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  editSource.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const row = (seq: number) => container.querySelector<HTMLElement>(`[data-row="${seq}"]`)?.closest('.log-row') ?? container.querySelector<HTMLElement>(`.log-row:nth-child(${seq})`);
const labelOf = (seq: number) => {
  const line = [...container.querySelectorAll<HTMLElement>('.log-line')].find((one) => one.textContent?.includes(LOGS[seq - 1]!.args[0] as string));
  return line?.querySelector<HTMLElement>('.log-site');
};

describe('call sites in the Logs panel', () => {
  it('labels each line with where it was logged, faint when that is no place in the app’s own code', async () => {
    await act(async () => root.render(<LogsPanel session={session()} />));
    expect(labelOf(1)?.textContent).toBe('CartPage.tsx:48');
    expect(labelOf(1)?.getAttribute('title')).toBe('addToCart · src/cart/CartPage.tsx:48:7');
    expect([labelOf(2), labelOf(3), labelOf(4)].map((label) => [label?.textContent, label?.classList.contains('faint')])).toEqual([
      ['via axios', true],
      ['…', true],
      ['location skipped', true],
    ]);
    expect(labelOf(5)).toBeNull();
    // Only a viewer the server lets open files gets a button.
    expect(labelOf(1)?.tagName).toBe('SPAN');
    expect(row(1)).toBeDefined();
  });

  it('opens the file in the editor from the label, without opening the line', async () => {
    await act(async () => receive({ t: 'init', server: { version: '0.11.0', port: 7357, addresses: [], edit: true }, sessions: [] }));
    await act(async () => root.render(<LogsPanel session={session()} />));
    const label = labelOf(1)!;
    expect(label.tagName).toBe('BUTTON');
    expect(label.getAttribute('aria-label')).toBe('Open src/cart/CartPage.tsx line 48 in the editor');
    await act(async () => label.click());
    expect(editSource).toHaveBeenCalledWith('s1', AT);
    expect(container.querySelector('.log-called')).toBeNull();
  });

  it('offers no editor for an app whose files the server cannot open, as one on a phone or a page served elsewhere', async () => {
    const elsewhere = { ...session().meta, editable: false };
    await act(async () => receive({ t: 'init', server: { version: '0.11.0', port: 7357, addresses: [], edit: true }, sessions: [elsewhere] }));
    await act(async () => root.render(<LogsPanel session={session()} />));
    expect(labelOf(1)?.tagName).toBe('SPAN');
    await act(async () => container.querySelector<HTMLElement>('[data-row="1"]')!.click());
    expect([...container.querySelectorAll('.log-called .tree-row')].map((one) => one.textContent)).toContain('addToCart src/cart/CartPage.tsx:48:7');
    expect(container.querySelector('button.f-open')).toBeNull();
  });

  it('shows where a line was called from once it is open: the app’s frames, the packages folded', async () => {
    await act(async () => root.render(<LogsPanel session={session()} />));
    const line = container.querySelector<HTMLElement>('[data-row="1"]')!;
    await act(async () => line.click());
    const called = container.querySelector('.log-called')!;
    expect(called.querySelector('.log-called-head')?.textContent).toBe('Called from');
    expect([...called.querySelectorAll('.tree-row')].map((one) => one.textContent)).toEqual([
      '1 frame from @capybara-devtools/core',
      'addToCart src/cart/CartPage.tsx:48:7',
      '2 frames from react-dom',
      'start src/main.tsx:3:7',
    ]);
  });

  it('finds the lines logged from a file or a function', async () => {
    await act(async () => root.render(<LogsPanel session={session()} />));
    const input = container.querySelector<HTMLInputElement>('input')!;
    const type = async (value: string) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type('CartPage.tsx');
    expect(container.querySelector('.toolbar .note')?.textContent).toBe('1 of 5');
    await type('addToCart');
    expect(container.querySelector('.toolbar .note')?.textContent).toBe('1 of 5');
  });
});

describe('a JS stack in a value tree', () => {
  it('shows the app’s frames and folds the rest, and opens a frame of the app in the editor', async () => {
    await act(async () => receive({ t: 'init', server: { version: '0.11.0', port: 7357, addresses: [], edit: true }, sessions: [] }));
    const stack = [
      'TypeError: boom',
      '    at save (src/cart.ts:12:7)',
      '    at commit (node_modules/react-dom/client.js:10:1)',
      '    at next (native)',
      '    at http://cdn.example.test/lib.js:1:1',
    ].join('\n');
    await act(async () =>
      root.render(
        <SessionIdContext.Provider value="s1">
          <JsonTree value={{ $t: 'error', name: 'TypeError', message: 'boom', stack }} expandDepth={1} />
        </SessionIdContext.Provider>,
      ),
    );
    const rows = [...container.querySelectorAll('.tree-row')].map((one) => one.textContent);
    expect(rows).toContain('save src/cart.ts:12:7');
    expect(rows).toContain('2 frames from react-dom and the engine');
    // A script of another origin is not mapped: shown as its path, not a button.
    expect(rows).toContain('/lib.js:1:1');
    const open = container.querySelector<HTMLButtonElement>('button.f-open')!;
    await act(async () => open.click());
    expect(editSource).toHaveBeenCalledWith('s1', expect.objectContaining({ file: 'src/cart.ts', line: 12, column: 7 }));
    expect(container.querySelectorAll('button.f-open')).toHaveLength(1);
  });
});

describe('the Initiator tab of a request', () => {
  const request = (extra: Partial<NetworkEntry> = {}): NetworkEntry => ({
    id: 'r1',
    seq: 1,
    ts: 1,
    initiator: 'fetch',
    method: 'GET',
    url: 'https://api.example.test/cart',
    requestHeaders: {},
    state: 'done',
    status: 200,
    ...extra,
  });
  const show = async (entry: NetworkEntry, changes: Partial<SessionState> = {}) => {
    await act(async () => root.render(<RequestDetail entry={entry} session={{ ...session(), ...changes }} onClose={() => {}} resize={null} />));
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((one) => one.textContent === 'Initiator')!;
    await act(async () => tab.click());
    return container.querySelector('.detail-body')!;
  };

  it('names the line that made it, opens it in the editor, and shows the calls that led there', async () => {
    await act(async () => receive({ t: 'init', server: { version: '0.11.0', port: 7357, addresses: [], edit: true }, sessions: [] }));
    const body = await show(request({ site: 1 }));
    expect(body.querySelector('.initiator-head')?.textContent).toContain('Called fromaddToCartsrc/cart/CartPage.tsx:48Open in editor');
    const open = [...body.querySelectorAll<HTMLButtonElement>('button')].find((one) => one.textContent === 'Open in editor')!;
    await act(async () => open.click());
    expect(editSource).toHaveBeenCalledWith('s1', AT);
    expect([...body.querySelectorAll('.tree-row')].map((one) => one.textContent)).toContain('2 frames from react-dom');
  });

  it('says a library sent it when no frame is the app’s, and why a request has no call site at all', async () => {
    const via = await show(request({ site: 2 }));
    expect(via.querySelector('.initiator-head')?.textContent).toMatch(/^Called fromaxios/);
    expect(via.textContent).toContain('No frame of the app’s own code: axios sent it from its own code');
    expect((await show(request())).textContent).toContain('No call site came with it');
    const old = { ...session().meta, info: { ...session().meta.info, sdk: { name: '@capybara-devtools/web', version: '0.10.0' } } };
    expect((await show(request(), { meta: old })).textContent).toContain("This app's SDK (0.10.0) does not tell where requests are made; 0.11.0 and later do.");
  });

  it('calls the kind of request its Type in the General section', async () => {
    await act(async () => root.render(<RequestDetail entry={request({ site: 1 })} session={session()} onClose={() => {}} resize={null} />));
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((one) => one.textContent === 'Headers')!;
    await act(async () => tab.click());
    expect(container.querySelector('.detail-body')?.textContent).toContain('Typefetch');
  });
});
