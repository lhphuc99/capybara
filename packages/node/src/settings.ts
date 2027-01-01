import { randomBytes } from 'node:crypto';

export interface NodeSettings {
  ignored(url: string): boolean;
  redact(headers: Record<string, string>): Record<string, string>;
  /** Tell the page, in the answer's `Server-Timing`, which request of the server's it was. */
  link: boolean;
  /** Capybara's own address, whose connection is not the app's. */
  capybara: { host: string; port: number };
}

export const newId = () => `s${randomBytes(8).toString('hex')}`;

/** Node gives a header several values as a list, and what an app set as a number as one. */
export function headersOf(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined) out[name] = Array.isArray(value) ? value.join(', ') : String(value);
  return out;
}

/** With why: fetch only says "fetch failed", and what failed is its cause. */
export function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { message?: string; code?: string; errors?: Array<{ message?: string }> } | undefined;
  // Trying each address of a host in turn fails with a list, and no message of its own.
  const why = cause?.message || cause?.errors?.map((one) => one.message).filter(Boolean).join('; ') || cause?.code;
  const message = error.message || (error as { code?: string }).code || error.name;
  return why && !message.includes(why) ? `${message}: ${why}` : message;
}
