import { describe, expect, it } from 'vitest';
import { graphqlOperations, graphqlSocketLabel, isGraphqlSocket, operationErrors, operationLabel, operationOf, queryPairs, queryParams, type BodyPreview } from '../src/index.js';

const json = (value: unknown, extra: Partial<BodyPreview> = {}): BodyPreview => ({ kind: 'text', text: JSON.stringify(value), contentType: 'application/json', ...extra });
const post = (body: BodyPreview) => ({ method: 'POST', url: 'http://api.test/graphql', requestBody: body });
const labelOf = (request: Parameters<typeof operationOf>[0]) => {
  const operation = operationOf(request);
  return operation && operationLabel(operation);
};

describe('graphqlOperations', () => {
  it('reads named, anonymous and shorthand operations', () => {
    expect(graphqlOperations('query GetUser($id: ID!) { user(id: $id) { name } }')).toEqual([{ type: 'query', name: 'GetUser', firstField: 'user' }]);
    expect(graphqlOperations('mutation { addItem(input: {id: 1, tags: ["a"]}) { id } }')).toEqual([{ type: 'mutation', firstField: 'addItem' }]);
    expect(graphqlOperations('{ me { id } }')).toEqual([{ type: 'query', firstField: 'me' }]);
    expect(graphqlOperations('subscription OnMessage { messageAdded { text } }')).toEqual([{ type: 'subscription', name: 'OnMessage', firstField: 'messageAdded' }]);
  });

  it('is not fooled by keywords that are field names, or that sit in comments and strings', () => {
    const document = `
      # query Commented { nope }
      fragment Plan on User { subscription { plan } query }
      query Billing($note: String = "mutation Fake { x }") @live {
        ...Plan
        """
        mutation InBlockString { y }
        """
        account { subscription { id } }
      }`;
    expect(graphqlOperations(document)).toEqual([{ type: 'query', name: 'Billing', firstField: 'account' }]);
  });

  it('lists every operation of a document', () => {
    expect(graphqlOperations('query A { a } mutation B { b }').map((operation) => operation.name)).toEqual(['A', 'B']);
    expect(graphqlOperations('shoes and socks')).toEqual([]);
  });
});

describe('operationOf', () => {
  it('names a GraphQL request by its operationName, its operation, or its first field', () => {
    expect(labelOf(post(json({ query: 'query GetUser { user { id } }', operationName: 'GetUser', variables: { id: 1 } })))).toBe('query GetUser');
    expect(labelOf(post(json({ query: 'query A { a } mutation B { b }', operationName: 'B' })))).toBe('mutation B');
    expect(labelOf(post(json({ query: '{ me { id } }' })))).toBe('query { me }');
  });

  it('reads batches, persisted queries, GET requests and uploads', () => {
    const calls = ['A', 'B', 'C', 'D'].map((name) => ({ query: `query ${name} { ${name.toLowerCase()} }`, operationName: name }));
    expect(operationOf(post(json(calls)))).toMatchObject({ kind: 'graphql', names: ['A', 'B', 'C', 'D'], batch: 4 });
    expect(labelOf(post(json(calls)))).toBe('query A, B, C +1');
    const mixed = [calls[0], { query: 'mutation AddItem($id: ID!) { addItem(id: $id) { id } }', operationName: 'AddItem' }];
    expect(labelOf(post(json(mixed)))).toBe('query A, mutation AddItem');
    expect(operationOf(post(json({ operationName: 'Feed', extensions: { persistedQuery: { version: 1, sha256Hash: 'abc123def456' } } })))).toEqual({
      kind: 'graphql',
      names: ['Feed'],
      persisted: true,
    });
    expect(labelOf(post(json({ extensions: { persistedQuery: { sha256Hash: 'abc123def456' } } })))).toBe('persisted abc123de');
    const hashed = encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: 'abc123def456' } }));
    expect(labelOf({ method: 'GET', url: `http://api.test/graphql?operationName=Feed&extensions=${hashed}` })).toBe('query Feed');
    const get = { method: 'GET', url: `http://api.test/graphql?query=${encodeURIComponent('query Search { search { id } }')}&variables=%7B%7D` };
    expect(labelOf(get)).toBe('query Search');
    const upload: BodyPreview = {
      kind: 'form',
      text: `operations=${JSON.stringify({ query: 'mutation Upload($file: Upload!) { upload(file: $file) }', variables: { file: null } })}\nmap={"0":["variables.file"]}\n0=[file a.png, image/png, 3 B]`,
    };
    expect(labelOf(post(upload))).toBe('mutation Upload');
  });

  it('names JSON-RPC calls by their method', () => {
    expect(labelOf(post(json({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } })))).toBe('tools/call');
    expect(operationOf(post(json([{ jsonrpc: '2.0', id: 1, method: 'a' }, { jsonrpc: '2.0', method: 'b' }])))).toEqual({ kind: 'json-rpc', names: ['a', 'b'], batch: 2 });
  });

  it('still finds the name in a body the SDK cut', () => {
    const cut = `{"operationName":"Huge","query":"query Huge { items { id name description ${'x '.repeat(50)}`;
    expect(operationOf(post({ kind: 'text', text: cut, truncated: true }))).toEqual({ kind: 'graphql', names: ['Huge'], types: ['query'] });
    expect(labelOf(post({ kind: 'text', text: `{"operationName":"Upload","variables":{"file":"${'x'.repeat(40)}`, truncated: true }))).toBe('graphql Upload');
    expect(labelOf(post({ kind: 'text', text: '{"operationName":"Huge","other":"', truncated: true }))).toBeUndefined();
    expect(operationOf(post({ kind: 'text', text: cut }))).toBeUndefined();
  });

  it('leaves other requests alone', () => {
    // A search API that calls its parameter query.
    expect(operationOf(post(json({ query: 'giày thể thao', page: 2 })))).toBeUndefined();
    expect(operationOf(post(json({ name: 'Ada' })))).toBeUndefined();
    expect(operationOf(post(json([1, 2, 3])))).toBeUndefined();
    expect(operationOf({ method: 'GET', url: 'http://api.test/users?query=ada' })).toBeUndefined();
    expect(operationOf({ method: 'GET', url: 'http://api.test/users' })).toBeUndefined();
    expect(operationOf(post({ kind: 'text', text: '{"query": broken' }))).toBeUndefined();
  });
});

describe('operationErrors', () => {
  const graphql = { kind: 'graphql' as const, names: ['GetUser'] };
  it('finds the errors a GraphQL or JSON-RPC API answers with status 200', () => {
    const response = json({ data: { me: null }, errors: [{ message: 'Not signed in', path: ['me', 'email'], extensions: { code: 'UNAUTHENTICATED' } }] });
    expect(operationErrors(graphql, response)).toEqual(['Not signed in (at me.email) [UNAUTHENTICATED]']);
    expect(operationErrors(graphql, json({ data: { me: { id: 1 } } }))).toEqual([]);
    expect(operationErrors({ kind: 'json-rpc', names: ['a'] }, json([{ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }, { jsonrpc: '2.0', id: 2, result: 1 }]))).toEqual([
      'Method not found [-32601]',
    ]);
    expect(operationErrors(undefined, response)).toEqual([]);
    expect(operationErrors(graphql, { kind: 'text', text: 'not json' })).toEqual([]);
  });
});

describe('queryParams', () => {
  it('decodes the first value of each name', () => {
    const params = queryParams('http://x.test/a?q=a+b%26c&q=second&empty&x=%E0%A4#hash');
    expect([...params]).toEqual([
      ['q', 'a b&c'],
      ['empty', ''],
      ['x', '%E0%A4'],
    ]);
    expect(queryPairs('/a?tag=a&tag=b')).toEqual([
      ['tag', 'a'],
      ['tag', 'b'],
    ]);
    expect(queryPairs('/a')).toEqual([]);
  });
});

describe('graphqlSocketLabel', () => {
  it("names a GraphQL socket's messages by type, operation and id", () => {
    expect(isGraphqlSocket('graphql-transport-ws')).toBe(true);
    expect(isGraphqlSocket('graphql-ws')).toBe(true);
    expect(isGraphqlSocket('chat')).toBe(false);
    expect(isGraphqlSocket(undefined)).toBe(false);
    const subscribe = { id: '1', type: 'subscribe', payload: { query: 'subscription OnMessage { messageAdded { text } }' } };
    expect(graphqlSocketLabel(JSON.stringify(subscribe))).toBe('subscribe OnMessage #1');
    expect(graphqlSocketLabel(JSON.stringify({ id: '1', type: 'start', payload: { query: '{ ticks }' } }))).toBe('start { ticks } #1');
    expect(graphqlSocketLabel(JSON.stringify({ id: '1', type: 'next', payload: { data: {} } }))).toBe('next #1');
    expect(graphqlSocketLabel(JSON.stringify({ type: 'connection_ack' }))).toBe('connection_ack');
    expect(graphqlSocketLabel('ping')).toBeUndefined();
    expect(graphqlSocketLabel('{"no":"type"}')).toBeUndefined();
  });
});
