import type { CapybaraClient } from '@capybara-devtools/core';
import { init, reportError, type NodeInitOptions } from './index.js';
import { nextFramework } from './next-request.js';

/** Marks Next.js starts its own lines with, in colour or not, and the line it prints per request. Its warnings, ⚠, are kept. */
const MARKS = ['✓', '○', '▲', 'ƒ', '└', '│'];
const PER_REQUEST = /^\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/.* in /;
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colours
const COLOURS = /\x1b\[[\d;]*m/g;

function ownLine(args: unknown[]): boolean {
  if (typeof args[0] !== 'string') return false;
  const text = args[0].replace(COLOURS, '').trimStart();
  if (text.startsWith('⨯')) {
    // An error thrown while it answered, which onRequestError is told of too, where the app has one.
    const error = args.find((arg) => arg instanceof Error);
    if (error) reportError(error);
    return error !== undefined;
  }
  return (text === '' && args.length === 1) || MARKS.some((mark) => text.startsWith(mark)) || PER_REQUEST.test(text);
}

/**
 * For `register()` of a Next.js app's `instrumentation.ts`, behind its two conditions: in development, and in the
 * Node.js runtime. Checked again here, as the edge runtime has none of what this needs.
 */
export function register(options: NodeInitOptions = {}): CapybaraClient | undefined {
  if (process.env.NEXT_RUNTIME === 'edge') return undefined;
  return init(options, { framework: nextFramework(), ownLine, opensFiles: true });
}

/** For its `onRequestError()`: an error thrown while a page rendered, in a route handler or in a server action. */
export function onRequestError(error: unknown, _request?: unknown, context?: { routePath?: string; routeType?: string; renderSource?: string }): void {
  const about = { ...(context?.routePath && { route: context.routePath }), ...(context?.routeType && { in: context.routeType }), ...(context?.renderSource && { render: context.renderSource }) };
  reportError(error, Object.keys(about).length > 0 ? about : undefined);
}
