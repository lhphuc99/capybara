import { matchesEverything, ruleEffect, ruleSummary, type MockBook, type MockDraft, type MockRule, type NetworkEntry, type SessionMeta } from '@capybara-devtools/protocol';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ViewerConnection } from './mcp-connection.js';
import type { Redactor } from './mcp-redact.js';
import { count, pickSession, sessionHeader, truncate } from './mcp-text.js';

interface MockToolContext {
  connection: ViewerConnection;
  redact: Redactor;
  run: (produce: () => Promise<string>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  /** The session with the requests it recorded. */
  open: (id: string | undefined) => Promise<{ meta: SessionMeta; requests: NetworkEntry[] }>;
}

const session = z.string().optional().describe('Session id from list_sessions. Defaults to the newest connected app, one on this computer first.');

export const MOCK_INSTRUCTIONS =
  "mock_request makes the app get another answer to a request, a delay or a failure, e.g. to see its error screen; remove_mock takes that back. Set one only when the user asks for it, say which are on, and remove yours when done: list_mocks lists them. A mock you set is for one request unless you pass times. To put a screen in a loading or error state, set a mock and have the app ask again (act_on_query to refetch a query, or reload_app).";

export function registerMockReads(server: McpServer, { connection, run, open, redact }: MockToolContext): void {
  server.registerTool(
    'list_mocks',
    {
      title: 'List the mocks of an app',
      description: 'Lists the rules that change what an app gets for its requests: what each is for and does, whether it is on, how many requests of this session it was for, and who set it. get_network marks the requests one was for.',
      inputSchema: { session },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const { meta, requests } = await open(args.session);
        return listText(meta, await connection.mocksOf(meta.info), requests, redact);
      }),
  );
}

export function registerMockWrites(server: McpServer, { connection, run, open, redact }: MockToolContext): void {
  const openMockable = async (id: string | undefined) => {
    const { server: info, sessions } = await connection.listSessions();
    if (info.mock === undefined) throw new Error(`The Capybara running here (${info.version}) cannot mock requests yet: update it, with npx capybara-devtools@latest or from the desktop app.`);
    return pickSession(sessions, id);
  };

  server.registerTool(
    'mock_request',
    {
      title: 'Mock a request',
      description:
        "Changes what the app gets for the requests a rule is for, until it is removed or Capybara stops: respond answers without asking the server, modify changes the status, headers or body given of the real answer, fail is a network error, delay waits before asking, block refuses it at once. In a page that runs the SDK, or a React Native app, rules are for fetch and XHR; in a page read through Chrome, for everything it loads. By default a rule is for one request and then turns itself off. The newest rule that matches wins.",
      inputSchema: {
        session,
        url: z.string().describe('What the address must be or hold: a path such as /api/cart (any origin), or a whole address. Without a ? the query does not matter.'),
        match: z.enum(['exact', 'contains', 'glob']).optional().describe('How url is compared: exact (the default), contains, or glob, where * stands for any characters.'),
        method: z.string().optional().describe('Only this HTTP method, e.g. POST. Any when left out.'),
        action: z.enum(['respond', 'modify', 'fail', 'delay', 'block']).describe('What to do with the request.'),
        status: z.number().int().optional().describe('respond, modify: the status, from 200 to 599.'),
        body: z.string().optional().describe('respond, modify: the body, as text; for JSON, the JSON text. get_request shows what the real one looks like.'),
        headers: z.record(z.string(), z.string()).optional().describe('respond, modify: headers to add or change. The content type is told from the body when left out.'),
        delay_ms: z.number().int().optional().describe('Milliseconds to wait first; needed for delay.'),
        times: z.number().int().min(0).optional().describe('How many requests it is for before it turns itself off: 1 by default, 0 for all until it is removed. An app that tries again (TanStack Query does, three times) needs 0 to get to its error state.'),
        note: z.string().optional().describe('What it is for, shown to the user beside it.'),
        id: z.string().optional().describe('Change this rule, from list_mocks, instead of adding one.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await openMockable(args.session);
        const times = args.times ?? 1;
        const rule: MockDraft = {
          ...(args.id && { id: args.id }),
          match: { kind: args.match ?? 'exact', url: args.url, ...(args.method && { method: [args.method] }) },
          action: args.action,
          ...(args.status !== undefined && { status: args.status }),
          ...(args.headers && { headers: args.headers }),
          ...(args.body !== undefined && { body: args.body }),
          ...(args.delay_ms !== undefined && { delayMs: args.delay_ms }),
          ...(times > 0 && { times }),
          ...(args.note && { note: args.note }),
          by: 'mcp',
        };
        const kept = (await connection.mock(meta.info.id, { op: 'set', rule }))!;
        const { off } = await connection.mocksOf(meta.info);
        return [
          `${sessionHeader(meta)}: ${redact.url(ruleSummary(kept))}, for ${times === 0 ? 'every such request until it is removed' : count(times, 'request')}. Rule ${kept.id}.`,
          off && 'All mocks of this app are turned off in the UI, so it does nothing until the user turns them on again.',
          !meta.connected && 'The app is not connected now; the rule applies once it is.',
          matchesEverything(kept.match) && 'It is for every request the app makes.',
          cookieNote(kept, meta),
          `Have the app make the request again, then get_network lists it with what the rule did.${times === 0 ? ` Remove it when done: remove_mock with id ${kept.id}.` : ''}`,
        ]
          .filter(Boolean)
          .join('\n');
      }),
  );

  server.registerTool(
    'remove_mock',
    {
      title: 'Remove a mock',
      description: 'Removes a rule by its id, so those requests get their real answer again at once. Without an id, removes the rules assistants set and leaves the ones the user made; all: true removes those too.',
      inputSchema: {
        session,
        id: z.string().optional().describe('Rule id from list_mocks or mock_request.'),
        all: z.boolean().optional().describe("Also the user's own rules. Only when they ask for it."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await openMockable(args.session);
        const { rules } = await connection.mocksOf(meta.info);
        const chosen = args.id ? rules.filter((rule) => rule.id === args.id) : args.all ? rules : rules.filter((rule) => rule.by === 'mcp');
        if (args.id && chosen.length === 0) throw new Error(`There is no rule ${args.id}. list_mocks lists them.`);
        for (const rule of chosen) await connection.mock(meta.info.id, { op: 'remove', ruleId: rule.id });
        const { requests } = await open(meta.info.id);
        return `${sessionHeader(meta)}: removed ${chosen.length === 0 ? 'nothing' : chosen.map((rule) => redact.url(ruleSummary(rule))).join(', ')}.\n${listText(meta, await connection.mocksOf(meta.info), requests, redact)}`;
      }),
  );
}

function cookieNote(rule: MockRule, meta: SessionMeta): string | false {
  if (!Object.keys(rule.headers ?? {}).some((name) => name.toLowerCase() === 'set-cookie')) return false;
  const inChrome = meta.info.sdk.name === 'chrome' || meta.info.plugins?.includes('browser');
  return inChrome ? 'Chrome stores its Set-Cookie as a real cookie.' : 'Its Set-Cookie is dropped: a page cannot be given a cookie this way.';
}

function listText(meta: SessionMeta, book: MockBook, requests: NetworkEntry[], redact: Redactor): string {
  const header = sessionHeader(meta);
  if (book.rules.length === 0) return `${header} has no mocks: its requests get their real answers.`;
  const on = book.off ? 0 : book.rules.filter((rule) => rule.enabled).length;
  return [
    `${header}: ${count(book.rules.length, 'mock')}, ${book.off ? 'all turned off together' : `${on} on`}. The first that matches a request wins.`,
    ...book.rules.map((rule) => {
      const hits = requests.filter((entry) => entry.mock?.rule === rule.id && entry.mock.action !== 'skipped').length;
      const left = rule.times === undefined ? undefined : rule.times - (rule.used ?? 0);
      const about = [
        rule.enabled ? 'on' : left !== undefined && left <= 0 ? 'off, used up' : 'off',
        left !== undefined && left > 0 && `${count(left, 'request')} left`,
        `${count(hits, 'request')} in this session`,
        rule.by === 'mcp' ? 'set by an assistant' : 'set by the user',
      ];
      const method = rule.match.method ? `${rule.match.method.join(', ')} ` : '';
      const body = rule.body === undefined ? '' : `\n    body: ${truncate(redact.text(rule.body), 200)}`;
      return `- ${rule.id}  ${method}${redact.url(rule.match.url)} (${rule.match.kind}) ${ruleEffect(rule)}  · ${about.filter(Boolean).join(' · ')}${rule.note ? ` · ${redact.tokens(rule.note)}` : ''}${body}`;
    }),
  ].join('\n');
}
