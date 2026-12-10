import type { LogLevel } from './index.js';

// What the browser itself reports of a page that the page never sees, in Capybara's words: Chrome's DevTools protocol
// names its reasons and issues but gives most of them no sentence.

/** `SameSiteUnspecifiedTreatedAsLax` → `same site unspecified treated as lax`, for a reason no sentence covers. */
export function humanize(name: string): string {
  return name
    .replace(/^(Warn|Exclude)/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .trim();
}

const COOKIE_REASONS: Record<string, { sent?: string; set?: string; both?: string }> = {
  SecureOnly: { sent: 'it is Secure and the request is not HTTPS', set: 'it is Secure and the page is not HTTPS' },
  NotOnPath: { sent: 'its Path does not cover this URL' },
  DomainMismatch: { sent: 'its Domain is not this host' },
  SameSiteStrict: { sent: 'SameSite=Strict, and the request comes from another site', set: 'SameSite=Strict, and it came on a request from another site' },
  SameSiteLax: { sent: 'SameSite=Lax, and the request comes from another site and is not a navigation', set: 'SameSite=Lax, and it came on a request from another site' },
  SameSiteUnspecifiedTreatedAsLax: { both: 'it has no SameSite, which means Lax, and the request comes from another site' },
  SameSiteNoneInsecure: { both: 'SameSite=None needs Secure, which it lacks' },
  UserPreferences: { both: 'the browser’s settings block it' },
  ThirdPartyPhaseout: { both: 'the browser blocks third-party cookies' },
  ThirdPartyBlockedInFirstPartySet: { both: 'the browser blocks third-party cookies' },
  PortMismatch: { sent: 'it was set by another port' },
  SchemeMismatch: { sent: 'it was set over another scheme (http or https)' },
  NameValuePairExceedsMaxSize: { both: 'it is too large' },
  SyntaxError: { set: 'the line cannot be read as a cookie' },
  SchemeNotSupported: { set: 'cookies are not set over this scheme' },
  OverwriteSecure: { set: 'it would replace a Secure cookie from a page that is not HTTPS' },
  InvalidDomain: { set: 'its Domain is not this site’s' },
  InvalidPrefix: { set: 'it breaks the rules of its __Secure- or __Host- prefix' },
  DisallowedCharacter: { set: 'it holds a character a cookie cannot' },
  NoCookieContent: { set: 'it is empty' },
  AnonymousContext: { both: 'the request is anonymous' },
};

/**
 * Why the browser held a cookie back from a request (`sent`) or refused a `Set-Cookie` (`set`), from its reason's name.
 * Chrome names every SameSite reason `Schemeful…` now, whether or not the sites differ only by http and https.
 */
export function cookieReason(reason: string, kind: 'sent' | 'set'): string {
  const name = reason.replace(/^Schemeful/, '');
  const known = COOKIE_REASONS[name];
  return known?.[kind] ?? known?.both ?? humanize(name);
}

const CORS_ERRORS: Record<string, string> = {
  MissingAllowOriginHeader: 'the answer has no Access-Control-Allow-Origin',
  MultipleAllowOriginValues: 'the answer has several Access-Control-Allow-Origin values, and browsers take only one',
  InvalidAllowOriginValue: 'the answer’s Access-Control-Allow-Origin is not a valid origin',
  AllowOriginMismatch: 'the answer’s Access-Control-Allow-Origin names another origin',
  WildcardOriginNotAllowed: 'the request sends cookies, and the answer allows any origin (*), which then does not count',
  InvalidAllowCredentials: 'the request sends cookies, and the answer lacks Access-Control-Allow-Credentials: true',
  PreflightMissingAllowOriginHeader: 'the preflight’s answer has no Access-Control-Allow-Origin',
  PreflightMultipleAllowOriginValues: 'the preflight’s answer has several Access-Control-Allow-Origin values',
  PreflightInvalidAllowOriginValue: 'the preflight’s Access-Control-Allow-Origin is not a valid origin',
  PreflightAllowOriginMismatch: 'the preflight’s Access-Control-Allow-Origin names another origin',
  PreflightWildcardOriginNotAllowed: 'the request sends cookies, and the preflight allows any origin (*), which then does not count',
  PreflightInvalidAllowCredentials: 'the request sends cookies, and the preflight lacks Access-Control-Allow-Credentials: true',
  PreflightInvalidStatus: 'the preflight’s answer is not a success (2xx)',
  PreflightDisallowedRedirect: 'the preflight was redirected, which browsers do not follow',
  MethodDisallowedByPreflightResponse: 'the preflight’s Access-Control-Allow-Methods leaves this method out',
  HeaderDisallowedByPreflightResponse: 'the preflight’s Access-Control-Allow-Headers leaves out a header the request sends',
  InvalidAllowMethodsPreflightResponse: 'the preflight’s Access-Control-Allow-Methods cannot be read',
  InvalidAllowHeadersPreflightResponse: 'the preflight’s Access-Control-Allow-Headers cannot be read',
  RedirectContainsCredentials: 'it was redirected to a URL with a user name or password',
  CorsDisabledScheme: 'the scheme of the URL does not allow requests from other origins',
  DisallowedByMode: 'the request’s mode (same-origin) does not allow another origin',
  InvalidResponse: 'the answer could not be used',
};

/** Why CORS refused a request, from Chrome's `corsError`, and the header that was wrong when Chrome says (`failedParameter`). */
export function corsReason(corsError: string, failedParameter?: string): string {
  const text = CORS_ERRORS[corsError] ?? humanize(corsError);
  return failedParameter ? `${text} (${failedParameter})` : text;
}

/** What `Audits.issueAdded` carries, as far as the sentences use it. */
export interface BrowserIssue {
  code: string;
  details: Record<string, any>;
}

/** A browser issue as a log entry: the sentence, how serious it is, and the request it is about. */
export interface IssueLine {
  level: LogLevel;
  text: string;
  request?: string;
}

/**
 * The sentence for an issue the browser reported. Undefined for an issue whose sentence the browser's own console
 * message already gives (CORS, Content Security Policy, mixed content), and for those Capybara does not show.
 */
export function issueLine({ code, details }: BrowserIssue): IssueLine | undefined {
  switch (code) {
    case 'CookieIssue': {
      const d = details.cookieIssueDetails ?? {};
      const name = d.cookie?.name ?? d.rawCookieLine?.split('=')[0] ?? 'a cookie';
      const where = d.cookieUrl ?? d.request?.url;
      const excluded: string[] = d.cookieExclusionReasons ?? [];
      const warnings: string[] = d.cookieWarningReasons ?? [];
      const reading = d.operation === 'ReadCookie';
      const reasons = (excluded.length ? excluded : warnings).map((reason) => cookieReason(reason.replace(/^(Exclude|Warn)/, ''), reading ? 'sent' : 'set'));
      const because = reasons.length ? `: ${reasons.join('; ')}` : '';
      if (excluded.length === 0) {
        return { level: 'warn', text: `The browser will soon ${reading ? 'hold back' : 'refuse'} the cookie ${name}${where ? ` of ${where}` : ''}${because}`, request: d.request?.requestId };
      }
      return {
        level: 'error',
        text: reading ? `The browser did not send the cookie ${name}${where ? ` with ${where}` : ''}${because}` : `The browser refused the cookie ${name}${where ? ` set by ${where}` : ''}${because}`,
        request: d.request?.requestId,
      };
    }
    case 'DeprecationIssue': {
      const d = details.deprecationIssueDetails ?? {};
      const at = d.sourceCodeLocation;
      const place = at?.url ? ` (${at.url}:${(at.lineNumber ?? 0) + 1})` : '';
      return { level: 'warn', text: `Deprecated: ${deprecation(d.type ?? 'something the page uses')}${place}` };
    }
    case 'BlockedByResponseIssue': {
      const d = details.blockedByResponseIssueDetails ?? {};
      return {
        level: 'error',
        text: `${d.request?.url ?? 'A request'} was blocked by the headers of its answer: ${humanize(d.reason ?? 'policy')}`,
        request: d.request?.requestId,
      };
    }
    case 'GenericIssue': {
      const d = details.genericIssueDetails ?? {};
      if (!d.errorType) return undefined;
      return { level: 'warn', text: humanize(d.errorType).replace(/^./, (first) => first.toUpperCase()), request: d.request?.requestId };
    }
    default:
      return undefined;
  }
}

const DEPRECATIONS: Record<string, string> = {
  XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload: 'a synchronous XMLHttpRequest on the main thread, which freezes the page while it waits',
  UnloadHandler: 'an unload handler, which browsers stop running',
  DocumentDomainSettingWithoutOriginAgentClusterHeader: 'setting document.domain',
};

function deprecation(type: string): string {
  return DEPRECATIONS[type] ?? humanize(type);
}
