import { operationLabel, queryPairs, queryParams, type Operation } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { JsonTree } from '../../components/JsonTree';
import { parseJson } from '../../format';
import type { NetworkEntry } from '../../store';
import { BodyView } from './DetailSections';

interface GraphqlCall {
  query?: string;
  operationName?: string;
  variables?: unknown;
  extensions?: unknown;
}

/** The GraphQL calls a request sent: its JSON body, one call or a batch, a GET's query string, or an upload's operations. */
function graphqlCalls(entry: NetworkEntry): GraphqlCall[] {
  const body = entry.requestBody;
  const parse = (text: string): GraphqlCall[] => {
    const parsed = parseJson(text);
    if (!parsed.ok) return [];
    const value = parsed.value as unknown;
    return (Array.isArray(value) ? value : [value]).filter((call): call is GraphqlCall => call !== null && typeof call === 'object');
  };
  if (body?.kind === 'form' && body.text) {
    const operations = /^operations=(.*)$/m.exec(body.text)?.[1];
    return operations ? parse(operations) : [];
  }
  if (body?.text) return parse(body.text);
  const params = queryParams(entry.url);
  const json = (name: string) => {
    const value = params.get(name);
    if (value === undefined) return undefined;
    const parsed = parseJson(value);
    return parsed.ok ? parsed.value : value;
  };
  return params.has('query') || params.has('extensions')
    ? [{ query: params.get('query'), operationName: params.get('operationName'), variables: json('variables'), extensions: json('extensions') }]
    : [];
}

/** A GraphQL request's query and variables, read apart, above the body as it was sent. */
export function GraphqlRequest({ entry, operation }: { entry: NetworkEntry; operation: Operation }) {
  const calls = useMemo(() => graphqlCalls(entry), [entry]);
  return (
    <>
      <div className="section">
        <h3>{operation.batch ? `Batch of ${operation.batch} operations` : 'Operation'}</h3>
        <p className="note">
          {operationLabel(operation)}
          {operation.persisted && ' · persisted query, sent by its hash without its text'}
        </p>
      </div>
      {calls.map((call, index) => (
        <div key={index} className="section">
          {/* Headings are upper case, which would hide the case of operation names: the query shows the name. */}
          {calls.length > 1 && <h3>Operation {index + 1}</h3>}
          {typeof call.query === 'string' ? (
            <>
              {calls.length === 1 && <h3>Query</h3>}
              <pre className="code gql-query">{call.query}</pre>
            </>
          ) : (
            calls.length > 1 && <p className="note">{call.operationName ?? 'No name'} · persisted query, sent by its hash without its text</p>
          )}
          {call.variables !== undefined && call.variables !== null && (
            <>
              <h3>Variables</h3>
              <JsonTree value={call.variables as never} raw expandDepth={2} />
            </>
          )}
          {call.extensions !== undefined && call.extensions !== null && (
            <>
              <h3>Extensions</h3>
              <JsonTree value={call.extensions as never} raw expandDepth={1} />
            </>
          )}
        </div>
      ))}
      {entry.requestBody && (
        <>
          <div className="section">
            <h3>Body as sent</h3>
          </div>
          <BodyView body={entry.requestBody} empty="No request body" expandDepth={0} />
        </>
      )}
    </>
  );
}

/** The errors a GraphQL or JSON-RPC API answered with, which a 2xx status hides. */
export function OperationErrors({ errors, operation, status }: { errors: string[]; operation: Operation; status?: number }) {
  if (errors.length === 0) return null;
  const shown = errors.slice(0, 5);
  return (
    <div className="callout">
      {errors.length === 1 ? 'The answer holds an error' : `The answer holds ${errors.length} errors`} under status {status ?? 'OK'}
      {operation.kind === 'graphql' ? ' (GraphQL errors)' : ' (JSON-RPC errors)'}:
      <ul>
        {shown.map((message, index) => (
          <li key={index}>{message}</li>
        ))}
      </ul>
      {errors.length > shown.length && `and ${errors.length - shown.length} more in the body.`}
    </div>
  );
}

/** The query string of a request's URL, decoded, as name and value. */
export function queryRows(url: string): Array<[string, string]> {
  return queryPairs(url);
}
