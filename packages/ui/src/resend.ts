import { isFlutterSession, isResendable, perfAppKey, sendFromRequest, validateSend, type ResendCommands } from '@capybara-devtools/protocol';
import { command } from './connection';
import { compact, headerLines, headersOf, pretty } from './mocks';
import { useStore, type NetworkEntry, type SessionState } from './store';

/** A request as its fields are typed. */
export interface SendForm {
  method: string;
  url: string;
  headers: string;
  /** The text of the body, or with `fields` a form's, `name=value` a line. */
  body: string;
  fields: boolean;
  credentials: boolean;
  /** The recorded request it started from. */
  of: string;
  /** The app it is of (`perfAppKey`): a reload is another session of the same, and another app must not send it. */
  app: string;
  /** Said above the fields, as that files are not there to send. */
  notes: string[];
}

export function useResend(session: SessionState): { supported: boolean; refused: string | undefined } {
  const local = useStore((state) => state.server?.mock === true);
  const { info, connected } = session.meta;
  return {
    supported: info.plugins?.includes('resend') === true,
    refused: !local ? 'Only the computer Capybara runs on can have the app send a request' : connected ? undefined : 'The app is not connected',
  };
}

export const mayResend = (entry: NetworkEntry, session: SessionState) => session.meta.info.plugins?.includes('resend') === true && isResendable(entry);

export function sendFormOf(entry: NetworkEntry, session: SessionState): SendForm {
  const { request, notes } = sendFromRequest(entry, session.meta.info);
  return {
    method: request.method,
    url: request.url,
    headers: headerLines(request.headers),
    body: request.form ? request.form.map(([name, value]) => `${name}=${value}`).join('\n') : pretty(request.body ?? ''),
    fields: request.form !== undefined,
    credentials: request.credentials === 'include',
    of: entry.id,
    app: perfAppKey(session.meta.info),
    notes,
  };
}

/** What the fields say, checked. JSON goes as apps send it, without the indentation it is edited with. */
export function requestOf(form: SendForm): ReturnType<typeof validateSend> {
  const fields = form.body
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const at = line.indexOf('=');
      return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
    });
  return validateSend({
    url: form.url,
    method: form.method.trim() || 'GET',
    headers: headersOf(form.headers),
    ...(form.body !== '' && (form.fields ? { form: fields } : { body: compact(form.body) })),
    ...(form.credentials && { credentials: 'include' }),
    of: form.of,
  });
}

export function sendFromApp(sessionId: string, params: ResendCommands['send']['params']): Promise<ResendCommands['send']['result']> {
  return command(sessionId, 'resend', 'send', params);
}

/** Who sends it, and so with what. */
export function sentBy(session: SessionState): string {
  const { info } = session.meta;
  if (info.platform === 'web') return 'The page sends it, with its own cookies, origin and sign-in.';
  return `The app sends it, from ${info.device?.isEmulator ? 'its emulator' : 'its device'}${isFlutterSession(info) ? ', through dart:io: what its own HTTP client adds is not added again' : ''}.`;
}
