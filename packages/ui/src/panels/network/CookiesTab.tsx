import { cookieReason, type NetworkCookie, type NetworkSetCookie } from '@capybara-devtools/protocol';
import type { ReactNode } from 'react';
import type { NetworkEntry } from '../../store';

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function flagsOf(cookie: NetworkCookie): string {
  return [cookie.httpOnly && 'HttpOnly', cookie.secure && 'Secure', cookie.sameSite].filter(Boolean).join(' · ') || '—';
}

/** A Set-Cookie line's value and its attributes, after its name. */
function splitLine(line: string): { value: string; attributes: string } {
  const [pair = '', ...attributes] = line.split(';');
  const equals = pair.indexOf('=');
  return { value: equals >= 0 ? pair.slice(equals + 1).trim() : '', attributes: attributes.map((part) => part.trim()).filter(Boolean).join(' · ') };
}

function CookieTable({ title, count, head, children }: { title: string; count: number; head: string[]; children: ReactNode }) {
  return (
    <div className="section">
      <h3>
        {title} <span className="n">{count}</span>
      </h3>
      <table className="cookie-table">
        <thead>
          <tr>
            {head.map((name) => (
              <th key={name}>{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** The cookies the browser sent with the request or held back, and those the answer set or the browser refused, with why. */
export function CookiesTab({ entry }: { entry: NetworkEntry }) {
  const cookies = entry.cookies ?? [];
  const lines = entry.setCookies ?? [];
  const sent = cookies.filter((cookie) => !cookie.blocked?.length);
  const held = cookies.filter((cookie) => cookie.blocked?.length);
  const stored = lines.filter((line) => !line.blocked?.length);
  const refused = lines.filter((line) => line.blocked?.length);
  const why = (reasons: string[], kind: 'sent' | 'set') => capitalize(reasons.map((reason) => cookieReason(reason, kind)).join('; '));
  return (
    <>
      {sent.length > 0 && (
        <CookieTable title="Sent with the request" count={sent.length} head={['Name', 'Value', 'Flags']}>
          {sent.map((cookie, index) => (
            <tr key={index}>
              <td>{cookie.name}</td>
              <td className="cookie-value">{cookie.value}</td>
              <td className="cookie-note">{flagsOf(cookie)}</td>
            </tr>
          ))}
        </CookieTable>
      )}
      {held.length > 0 && (
        <CookieTable title="Not sent" count={held.length} head={['Name', 'Value', 'Why']}>
          {held.map((cookie, index) => (
            <tr key={index}>
              <td>{cookie.name}</td>
              <td className="cookie-value">{cookie.value}</td>
              <td className="cookie-note">{why(cookie.blocked!, 'sent')}</td>
            </tr>
          ))}
        </CookieTable>
      )}
      {stored.length > 0 && (
        <CookieTable title="Set by the response" count={stored.length} head={['Name', 'Value', 'Attributes']}>
          {stored.map((line: NetworkSetCookie, index) => {
            const { value, attributes } = splitLine(line.line);
            return (
              <tr key={index}>
                <td>{line.name ?? '—'}</td>
                <td className="cookie-value">{value}</td>
                <td className="cookie-note">{attributes || '—'}</td>
              </tr>
            );
          })}
        </CookieTable>
      )}
      {refused.length > 0 && (
        <CookieTable title="Refused" count={refused.length} head={['Line', 'Why']}>
          {refused.map((line, index) => (
            <tr key={index}>
              <td className="cookie-value">{line.line}</td>
              <td className="cookie-note text-error">{why(line.blocked!, 'set')}</td>
            </tr>
          ))}
        </CookieTable>
      )}
      {cookies.length === 0 && lines.length === 0 && <p className="note">No cookies went with this request, and its answer set none.</p>}
      <p className="note">What the browser sent and stored, HttpOnly cookies included. MCP shows their names and hides their values unless it runs with --show-secrets.</p>
    </>
  );
}
