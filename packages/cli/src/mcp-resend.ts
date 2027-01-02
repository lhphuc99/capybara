import { callSiteOf, isFlutterSession, isResendable, sendFromRequest, validateSend, type NetworkEntry, type SendRequest, type SessionMeta, type SessionModel } from '@capybara-devtools/protocol';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ViewerConnection } from './mcp-connection.js';
import { requestDetail } from './mcp-network.js';
import { HIDDEN, SECRET_NAME, type Redactor } from './mcp-redact.js';
import { sessionHeader } from './mcp-text.js';

interface ResendToolContext {
  connection: ViewerConnection;
  redact: Redactor;
  run: (produce: () => Promise<string>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  /** The session with the requests it recorded. */
  open: (id: string | undefined) => Promise<{ meta: SessionMeta; requests: NetworkEntry[]; sites: SessionModel['sites'] }>;
}

/** How long an answer is waited for. */
const ANSWER_MS = 10_000;

export const RESEND_INSTRUCTIONS =
  'send_request has the app itself send a request again, as it was or changed, signed in as its user: a server takes one that is not a GET as it takes any other, so send those only when the user asks for it.';

export function registerResendTool(server: McpServer, { connection, run, open, redact }: ResendToolContext): void {
  server.registerTool(
    'send_request',
    {
      title: 'Send a request from the app',
      description:
        'Has the app send a request it made before, as it was or with what you give changed, and waits for the answer: to try a fix on the server, other parameters or another body. The app sends it, so it has the app’s cookies, origin and sign-in, and CORS applies as it does to the app. Values hidden from you, such as tokens, go with it as they were; leave them as [hidden] in what you change. They stay behind when url is of another origin.',
      inputSchema: {
        session: z.string().optional().describe('Session id from list_sessions. Defaults to the newest connected app, one on this computer first.'),
        id: z.string().describe('The request to start from, from get_network.'),
        url: z.string().optional().describe('Another address, or a path of the same origin.'),
        method: z.string().optional().describe('Another method.'),
        headers: z.record(z.string(), z.string().nullable()).optional().describe('Headers to add or change; null takes one out.'),
        body: z.string().optional().describe('Another body, as text; "" for none. For JSON, the JSON text.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const { meta, requests } = await open(args.session);
        const entry = requests.find((request) => request.id === args.id);
        if (!entry) throw new Error(`There is no request ${args.id} in this session. get_network lists the ids.`);
        if (!meta.info.plugins?.includes('resend')) throw new Error(cannotSend(meta));
        if (!meta.connected) throw new Error(`${sessionHeader(meta)} is not connected: open the app again.`);
        if (!isResendable(entry)) throw new Error('This is not a request of the app’s own code (fetch or XHR), so the app cannot send it again.');
        const { request, notes } = changed(entry, meta, args, redact);
        const { id, withheld } = await connection.resend(meta.info.id, request);
        const said = [
          ...notes,
          ...(withheld?.length ? [`It went without ${withheld.join(', ')}: the app hides the value and no longer has it.`] : []),
        ];
        if (id === undefined) return [`${sessionHeader(meta)}: sent. The app does not record requests to this address, so its answer is not known.`, ...said].join('\n');
        for (let waited = 0, step = 200; ; waited += step, step = Math.min(step * 2, 2_000)) {
          await new Promise((done) => setTimeout(done, step));
          const now = await open(meta.info.id);
          const answer = now.requests.find((one) => one.id === id);
          if (answer && answer.state !== 'pending') return [sessionHeader(meta), ...said, requestDetail(answer, redact, 'preview', callSiteOf({ sites: now.sites }, answer))].join('\n');
          if (waited > ANSWER_MS) return [`${sessionHeader(meta)}: sent as ${id}; its answer has not come yet. get_request with that id reads it.`, ...said].join('\n');
        }
      }),
  );
}

function changed(entry: NetworkEntry, meta: SessionMeta, args: { url?: string; method?: string; headers?: Record<string, string | null>; body?: string }, redact: Redactor): { request: SendRequest; notes: string[] } {
  const { request, notes } = sendFromRequest(entry, meta.info);
  const url = args.url === undefined ? request.url : addressOf(args.url, request.url);
  const elsewhere = originOf(url) !== originOf(request.url);
  const headers = { ...request.headers };
  if (elsewhere) {
    const shown = redact.headers(headers);
    for (const name of Object.keys(headers)) {
      if (!SECRET_NAME.test(name) && shown[name] === headers[name]) continue;
      delete headers[name];
      notes.push(`${name} stayed behind, as the address is of another origin.`);
    }
  }
  const text = request.body ?? request.form?.map(([name, value]) => `${name}=${value}`).join('&');
  if (elsewhere && args.body === undefined && text !== undefined && redact.text(text) !== text) {
    throw new Error('Its body holds values hidden from you, which do not go to another origin: give the body to send');
  }
  for (const [name, value] of Object.entries(args.headers ?? {})) {
    const known = Object.keys(headers).find((one) => one.toLowerCase() === name.toLowerCase());
    if (value === HIDDEN) {
      if (known === undefined && !elsewhere) throw new Error(`The request had no ${name} to keep`);
      continue;
    }
    if (known !== undefined) delete headers[known];
    if (value !== null) headers[name] = value;
  }
  const body = args.body === undefined ? request.body : restore(args.body, elsewhere ? undefined : request.body);
  const made = {
    ...request,
    url,
    ...(args.method !== undefined && { method: args.method }),
    headers,
    body: body || undefined,
    ...(args.body !== undefined && { form: undefined }),
  };
  const checked = validateSend(made);
  if (!checked.ok) throw new Error(checked.error);
  return { request: checked.request, notes: args.body === undefined ? notes : notes.filter((note) => !/ body /.test(note)) };
}

/** The address asked for, whole, with the parameters hidden from the assistant as they were. */
function addressOf(given: string, was: string): string {
  let url: URL;
  try {
    url = new URL(given, was);
  } catch {
    throw new Error(`${given} is not an address`);
  }
  const before = new URL(was);
  for (const [name, value] of [...url.searchParams]) {
    if (value !== HIDDEN) continue;
    const real = url.origin === before.origin ? before.searchParams.get(name) : null;
    if (real === null) throw new Error(`${name} is hidden and cannot go to this address: give a value, or leave it out`);
    url.searchParams.set(name, real);
  }
  return url.href;
}

/** Puts back what was hidden in a body: each `[hidden]` of a JSON body stands for what the original has in its place. */
function restore(body: string, was: string | undefined): string {
  if (!body.includes(HIDDEN)) return body;
  const gone = () => new Error(`The body holds ${HIDDEN} where the request it starts from has nothing to put back: give a value`);
  if (was === undefined) throw gone();
  const put = (value: unknown, real: unknown): unknown => {
    if (value === HIDDEN) {
      if (real === undefined) throw gone();
      return real;
    }
    if (typeof value !== 'object' || value === null) return value;
    const from = typeof real === 'object' && real !== null ? (real as Record<string, unknown>) : {};
    if (Array.isArray(value)) return value.map((item, index) => put(item, from[index]));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, put(item, from[key])]));
  };
  let given: unknown;
  let real: unknown;
  try {
    given = JSON.parse(body);
    real = JSON.parse(was);
  } catch {
    throw gone();
  }
  return JSON.stringify(put(given, real));
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function cannotSend(meta: SessionMeta): string {
  const { info } = meta;
  if (isFlutterSession(info)) return `${sessionHeader(meta)} cannot send requests for Capybara: a Flutter app needs the capybara_devtools package for it.`;
  if (info.platform === 'node') return `${sessionHeader(meta)} is a server; the app that asked it can send its request again.`;
  return `${sessionHeader(meta)} runs ${info.sdk.name} ${info.sdk.version}, which cannot send requests for Capybara. Its latest version can.`;
}
