import { describe, expect, it } from 'vitest';
import { cookieReason, corsReason, humanize, issueLine } from '../src/index.js';

describe('what the browser reports, in words', () => {
  it('says why a cookie was held back or refused', () => {
    expect(cookieReason('SameSiteStrict', 'sent')).toBe('SameSite=Strict, and the request comes from another site');
    expect(cookieReason('SchemefulSameSiteLax', 'sent')).toBe('SameSite=Lax, and the request comes from another site and is not a navigation');
    expect(cookieReason('InvalidDomain', 'set')).toBe('its Domain is not this site’s');
    expect(cookieReason('NotOnPath', 'sent')).toBe('its Path does not cover this URL');
    expect(cookieReason('SomethingNew', 'set')).toBe('something new');
  });

  it('says why CORS refused a request', () => {
    expect(corsReason('MissingAllowOriginHeader')).toBe('the answer has no Access-Control-Allow-Origin');
    expect(corsReason('HeaderDisallowedByPreflightResponse', 'x-api-key')).toBe(
      'the preflight’s Access-Control-Allow-Headers leaves out a header the request sends (x-api-key)',
    );
    expect(humanize('PreflightMissingAllowExternal')).toBe('preflight missing allow external');
  });

  it('writes a line for the issues Chrome gives no sentence, and none where its console has one', () => {
    expect(
      issueLine({
        code: 'CookieIssue',
        details: {
          cookieIssueDetails: {
            cookie: { name: 'promo', path: '/', domain: 'shop.localhost' },
            cookieExclusionReasons: ['ExcludeSameSiteStrict'],
            cookieWarningReasons: [],
            operation: 'ReadCookie',
            cookieUrl: 'http://api.localhost/cart',
            request: { requestId: '42.1', url: 'http://api.localhost/cart' },
          },
        },
      }),
    ).toEqual({
      level: 'error',
      text: 'The browser did not send the cookie promo with http://api.localhost/cart: SameSite=Strict, and the request comes from another site',
      request: '42.1',
    });
    expect(
      issueLine({
        code: 'DeprecationIssue',
        details: { deprecationIssueDetails: { type: 'XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload', sourceCodeLocation: { url: 'http://localhost:5173/src/legacy.js', lineNumber: 9 } } },
      }),
    ).toEqual({ level: 'warn', text: 'Deprecated: a synchronous XMLHttpRequest on the main thread, which freezes the page while it waits (http://localhost:5173/src/legacy.js:10)' });
    expect(issueLine({ code: 'CorsIssue', details: {} })).toBeUndefined();
    expect(issueLine({ code: 'MixedContentIssue', details: {} })).toBeUndefined();
    expect(issueLine({ code: 'LowTextContrastIssue', details: {} })).toBeUndefined();
  });
});
