import type { BodyPreview } from './index.js';

// Which operation a request runs, for APIs that send every call to one URL: GraphQL and JSON-RPC.

export type GraphqlOperationType = 'query' | 'mutation' | 'subscription';

export interface Operation {
  kind: 'graphql' | 'json-rpc';
  /** Operation names for GraphQL (`{ field }` for an anonymous one), methods for JSON-RPC; several in a batch. */
  names: string[];
  /** GraphQL only, one per name; undefined where the request does not say, as a persisted query sent by POST. */
  types?: Array<GraphqlOperationType | undefined>;
  /** How many calls a batch holds, when the body is an array. */
  batch?: number;
  /** A GraphQL query sent by its hash (automatic persisted queries), without its text. */
  persisted?: true;
}

export interface GraphqlOperationInfo {
  type: GraphqlOperationType;
  name?: string;
  /** The first field the operation selects, to name an anonymous one by. */
  firstField?: string;
}

/** A document longer than this is cut: names come first, and the rest only costs time. */
const MAX_DOCUMENT = 100_000;
const MAX_OPERATIONS = 10;
const LABEL_NAMES = 3;

/**
 * The operations of a GraphQL document, read without a parser: comments and strings are skipped, and only keywords
 * outside every selection set count, since `query`, `mutation` and `subscription` are also valid field names.
 */
export function graphqlOperations(document: string): GraphqlOperationInfo[] {
  const text = document.length > MAX_DOCUMENT ? document.slice(0, MAX_DOCUMENT) : document;
  const operations: GraphqlOperationInfo[] = [];
  let depth = 0;
  // Braces inside arguments and variable defaults are object values, not selection sets.
  let parens = 0;
  // An operation whose keyword was read, waiting for its name or its selection set.
  let pending: GraphqlOperationInfo | undefined;
  let skipping = false;
  // The operation whose first field is still to be read.
  let current: GraphqlOperationInfo | undefined;
  let i = 0;
  while (i < text.length && operations.length < MAX_OPERATIONS) {
    const char = text[i]!;
    if (char === '#') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (char === '"') {
      i = skipString(text, i);
      continue;
    }
    if (char === '(') parens++;
    else if (char === ')') parens = Math.max(0, parens - 1);
    else if (char === '{' && parens === 0) {
      if (depth === 0) {
        if (pending) {
          operations.push(pending);
          current = pending;
        } else if (!skipping) {
          const shorthand: GraphqlOperationInfo = { type: 'query' };
          operations.push(shorthand);
          current = shorthand;
        }
        pending = undefined;
      }
      depth++;
    } else if (char === '}' && parens === 0) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        current = undefined;
        skipping = false;
      }
    } else if (char === '.' && text.startsWith('...', i)) {
      // A fragment spread or inline fragment: its name, or `on Type`, is not a field.
      i += 3;
      for (let words = 0; words < 2; words++) {
        while (i < text.length && /[\s,]/.test(text[i]!)) i++;
        const start = i;
        while (i < text.length && /[_0-9A-Za-z]/.test(text[i]!)) i++;
        if (text.slice(start, i) !== 'on') break;
      }
      continue;
    } else if (/[_A-Za-z]/.test(char)) {
      const start = i;
      while (i < text.length && /[_0-9A-Za-z]/.test(text[i]!)) i++;
      const word = text.slice(start, i);
      // A directive's name (`@live`) is not the operation's.
      if (text[start - 1] === '@') continue;
      if (depth === 0 && parens === 0) {
        if (word === 'query' || word === 'mutation' || word === 'subscription') {
          if (!pending) pending = { type: word };
        } else if (word === 'fragment') {
          skipping = true;
        } else if (pending && pending.name === undefined && !skipping) {
          pending.name = word;
        }
      } else if (depth === 1 && parens === 0 && current && current.firstField === undefined && !skipping) {
        current.firstField = word;
      }
      continue;
    }
    i++;
  }
  return operations;
}

/** Past the end of the string that starts at `start`, a block string (`"""`) or a plain one. */
function skipString(text: string, start: number): number {
  if (text.startsWith('"""', start)) {
    let i = start + 3;
    while (i < text.length) {
      if (text[i] === '\\' && text.startsWith('"""', i + 1)) i += 4;
      else if (text.startsWith('"""', i)) return i + 3;
      else i++;
    }
    return i;
  }
  let i = start + 1;
  while (i < text.length && text[i] !== '"' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

interface RequestLike {
  method: string;
  url: string;
  requestBody?: BodyPreview;
}

/** The GraphQL or JSON-RPC operation a request runs, from its URL and the body the app sent; undefined for other requests. */
export function operationOf(request: RequestLike): Operation | undefined {
  try {
    const body = request.requestBody;
    if (body?.kind === 'form' && body.text) {
      // A GraphQL upload (multipart request spec) puts the request in a field named operations.
      const field = /^operations=(.*)$/m.exec(body.text)?.[1];
      return field === undefined ? undefined : fromJson(field, false);
    }
    // Most JSON bodies are neither: these keys are cheaper to look for than parsing every body.
    if (body?.text !== undefined && /^\s*[[{]/.test(body.text) && /"(?:query|jsonrpc|extensions|operationName)"/.test(body.text)) {
      return fromJson(body.text, body.truncated === true);
    }
    if (request.method.toUpperCase() === 'GET' && request.url.includes('?')) return fromQueryString(request.url);
  } catch {
    // a body that only looks like JSON
  }
  return undefined;
}

function fromQueryString(url: string): Operation | undefined {
  const params = queryParams(url);
  const query = params.get('query');
  const extensions = params.get('extensions');
  const call: Record<string, unknown> = {};
  if (query !== undefined) call.query = query;
  if (params.get('operationName')) call.operationName = params.get('operationName');
  if (extensions !== undefined) {
    try {
      call.extensions = JSON.parse(extensions);
    } catch {
      return undefined;
    }
  }
  return graphqlCall(call, true);
}

/** The parameters of a URL's query string, decoded and in order, repeated names included; works without the DOM's URL. */
export function queryPairs(url: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const start = url.indexOf('?');
  if (start < 0) return pairs;
  const end = url.indexOf('#', start);
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text.replace(/\+/g, ' '));
    } catch {
      return text;
    }
  };
  for (const pair of url.slice(start + 1, end < 0 ? undefined : end).split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    pairs.push([decode(equals < 0 ? pair : pair.slice(0, equals)), decode(equals < 0 ? '' : pair.slice(equals + 1))]);
  }
  return pairs;
}

/** The first value of each query parameter. */
export function queryParams(url: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const [name, value] of queryPairs(url)) if (!params.has(name)) params.set(name, value);
  return params;
}

function fromJson(text: string, truncated: boolean): Operation | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return truncated ? fromCutJson(text) : undefined;
  }
  const calls = Array.isArray(value) ? value : [value];
  if (calls.length === 0) return undefined;
  const rpc = calls.map(rpcCall);
  if (rpc.every((name) => name !== undefined)) return { kind: 'json-rpc', names: rpc as string[], ...(Array.isArray(value) && { batch: calls.length }) };
  const graphql = calls.map((call) => (call !== null && typeof call === 'object' ? graphqlCall(call as Record<string, unknown>) : undefined));
  if (graphql.some((operation) => operation === undefined)) return undefined;
  const operations = graphql as Operation[];
  const types = operations.map((operation) => operation.types?.[0]);
  return {
    kind: 'graphql',
    names: operations.flatMap((operation) => operation.names),
    ...(types.some((type) => type !== undefined) && { types }),
    ...(Array.isArray(value) && { batch: calls.length }),
    ...(operations.some((operation) => operation.persisted) && { persisted: true }),
  };
}

/** A body cut by the SDK no longer parses; its first names are still in what was kept. */
function fromCutJson(text: string): Operation | undefined {
  if (/"jsonrpc"\s*:\s*"2\.0"/.test(text)) {
    const method = /"method"\s*:\s*"((?:[^"\\]|\\.){1,200})"/.exec(text)?.[1];
    if (method) return { kind: 'json-rpc', names: [method] };
  }
  const name = /"operationName"\s*:\s*"([_A-Za-z][_0-9A-Za-z]{0,199})"/.exec(text)?.[1];
  const start = /"query"\s*:\s*"(?:\s|\\[nrt])*(query|mutation|subscription|\{)/.exec(text)?.[1];
  // Apollo sends operationName and variables before query, so large variables cut the query off.
  if (!name || !/"(?:query|variables|extensions)"\s*:/.test(text)) return undefined;
  return { kind: 'graphql', names: [name], ...(start && { types: [start === '{' ? 'query' : (start as GraphqlOperationType)] }) };
}

function rpcCall(call: unknown): string | undefined {
  if (call === null || typeof call !== 'object') return undefined;
  const { jsonrpc, method } = call as { jsonrpc?: unknown; method?: unknown };
  return jsonrpc === '2.0' && typeof method === 'string' ? method : undefined;
}

/** `viaGet`: GET may only run queries, so a persisted one sent that way is known to be one. */
function graphqlCall(call: Record<string, unknown>, viaGet = false): Operation | undefined {
  const operationName = typeof call.operationName === 'string' && call.operationName ? call.operationName : undefined;
  if (typeof call.query === 'string') {
    const operations = graphqlOperations(call.query);
    // A search API's {"query": "shoes"} has no selection set.
    if (operations.length === 0) return undefined;
    const chosen = (operationName && operations.find((operation) => operation.name === operationName)) || operations[0]!;
    const name = operationName ?? chosen.name ?? (chosen.firstField ? `{ ${chosen.firstField} }` : '{ }');
    return { kind: 'graphql', names: [name], types: [chosen.type] };
  }
  const persisted = (call.extensions as { persistedQuery?: { sha256Hash?: unknown } } | undefined)?.persistedQuery;
  if (persisted && typeof persisted === 'object') {
    const hash = typeof persisted.sha256Hash === 'string' ? persisted.sha256Hash.slice(0, 8) : 'persisted';
    return { kind: 'graphql', names: [operationName ?? hash], ...(viaGet && { types: ['query' as const] }), persisted: true };
  }
  return undefined;
}

/** How a request's operation reads in a list: `query GetUser`, `query GetCart, mutation AddItem`, `tools/call`. */
export function operationLabel(operation: Operation): string {
  const shown = operation.names.slice(0, LABEL_NAMES);
  const more = operation.names.length > LABEL_NAMES ? ` +${operation.names.length - LABEL_NAMES}` : '';
  if (operation.kind === 'json-rpc') return `${shown.join(', ')}${more}`;
  const word = (index: number) => operation.types?.[index] ?? (operation.persisted ? 'persisted' : 'graphql');
  if (operation.names.every((_, index) => word(index) === word(0))) return `${word(0)} ${shown.join(', ')}${more}`;
  return `${shown.map((name, index) => `${word(index)} ${name}`).join(', ')}${more}`;
}

/** The errors a GraphQL or JSON-RPC API answered with, which come with status 200 and would read as success. */
export function operationErrors(operation: Operation | undefined, response: BodyPreview | undefined): string[] {
  if (!operation || response?.text === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(response.text);
  } catch {
    return [];
  }
  const replies = Array.isArray(value) ? value : [value];
  const messages: string[] = [];
  for (const reply of replies) {
    if (reply === null || typeof reply !== 'object') continue;
    if (operation.kind === 'graphql') {
      const errors = (reply as { errors?: unknown }).errors;
      if (Array.isArray(errors)) for (const error of errors) messages.push(errorMessage(error));
    } else if ('error' in reply && (reply as { error?: unknown }).error) {
      messages.push(errorMessage((reply as { error: unknown }).error));
    }
  }
  return messages;
}

function errorMessage(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error);
  // JSON-RPC puts the code beside the message; GraphQL servers put theirs in extensions.
  const { message, path, code: rpcCode, extensions } = error as { message?: unknown; path?: unknown; code?: unknown; extensions?: { code?: unknown } };
  const code = rpcCode ?? extensions?.code;
  const text = typeof message === 'string' ? message : JSON.stringify(error);
  const where = Array.isArray(path) && path.length > 0 ? ` (at ${path.join('.')})` : '';
  const what = typeof code === 'number' || typeof code === 'string' ? ` [${code}]` : '';
  return `${text}${where}${what}`;
}

/** Subprotocols of GraphQL over WebSocket: graphql-ws's, and the older subscriptions-transport-ws's. */
const GRAPHQL_SOCKETS = new Set(['graphql-transport-ws', 'graphql-ws']);

export function isGraphqlSocket(protocol: string | undefined): boolean {
  return protocol !== undefined && GRAPHQL_SOCKETS.has(protocol);
}

/**
 * What a message of a GraphQL socket is, e.g. `subscribe OnMessage #1` or `next #1`, so one subscription's messages
 * can be told and filtered by id; undefined when the message is not one.
 */
export function graphqlSocketLabel(text: string | undefined): string | undefined {
  if (text === undefined || !text.startsWith('{')) return undefined;
  let message: { type?: unknown; id?: unknown; payload?: { query?: unknown; operationName?: unknown } };
  try {
    message = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof message.type !== 'string') return undefined;
  const id = typeof message.id === 'string' || typeof message.id === 'number' ? ` #${message.id}` : '';
  let name = '';
  if ((message.type === 'subscribe' || message.type === 'start') && message.payload) {
    const { operationName, query } = message.payload;
    const operation = typeof query === 'string' ? graphqlOperations(query)[0] : undefined;
    const named = typeof operationName === 'string' && operationName ? operationName : (operation?.name ?? (operation?.firstField ? `{ ${operation.firstField} }` : ''));
    name = named ? ` ${named}` : '';
  }
  return `${message.type}${name}${id}`;
}
