import { describe, expect, it } from 'vitest';
import { utcWeek } from '../src/fetch-policy.ts';
import { runConfig } from '../src/scheduler.ts';
import { extensionHeaders, requestSimilarweb, responseMetadata, retryAfter, TrafficFetchError } from '../src/similarweb.ts';

describe('Similarweb request policy', () => {
  it('resets on UTC Monday, including year boundaries and Taipei Monday morning', () => {
    for (const [at, start, end] of [
      ['2026-11-09T07:59:59+08:00', '2026-11-02', '2026-11-09'],
      ['2026-11-09T08:00:00+08:00', '2026-11-09', '2026-11-16'],
      ['2027-01-01T12:00:00Z', '2026-12-28', '2027-01-04'],
    ]) {
      const week = utcWeek(new Date(at));
      expect(week.start.toISOString()).toBe(`${start}T00:00:00.000Z`);
      expect(week.end.toISOString()).toBe(`${end}T00:00:00.000Z`);
    }
  });

  it('defaults to a bounded weekly allowance and never treats zero as unlimited', () => {
    expect(runConfig({})).toMatchObject({ weeklyBudget: 15, probeIntervalHours: 24, quotaCooldownHours: 168 });
    expect(runConfig({ SITE_WEEKLY_BUDGET: '0' }).weeklyBudget).toBe(0);
    expect(runConfig({ SITE_WEEKLY_BUDGET: 'auto' }).weeklyBudget).toBeNull();
    for (const value of ['-1', 'Infinity', 'NaN', '1.5', '9007199254740992', ''])
      expect(runConfig({ SITE_WEEKLY_BUDGET: value }).weeklyBudget).toBe(15);
  });

  it('reads Retry-After seconds and HTTP dates, rejecting invalid and expired values', () => {
    const now = new Date('2026-11-06T08:00:00Z');
    expect(retryAfter('3600', now)?.toISOString()).toBe('2026-11-06T09:00:00.000Z');
    expect(retryAfter('Mon, 09 Nov 2026 00:00:00 GMT', now)?.toISOString()).toBe('2026-11-09T00:00:00.000Z');
    for (const value of [null, '', 'garbage', '0', '99999999999999999999', 'Thu, 05 Nov 2026 00:00:00 GMT'])
      expect(retryAfter(value, now)).toBeNull();
  });

  it('recognizes quota responses even with HTTP 200, preserving the actual HTTP status', async () => {
    const now = new Date('2026-11-06T08:00:00Z');
    const request = (async () =>
      new Response(JSON.stringify({ exceeded: true, userState: 'anonymous' }), {
        status: 200,
        headers: { 'retry-after': '3600' },
      })) as typeof fetch;
    await expect(requestSimilarweb('example.com', request, now)).rejects.toMatchObject({
      status: 429,
      httpStatus: 200,
      retryAt: new Date('2026-11-06T09:00:00Z'),
    });
    const refused = (async () => new Response('', { status: 429 })) as typeof fetch;
    await expect(requestSimilarweb('example.com', refused, now)).rejects.toBeInstanceOf(TrafficFetchError);
  });

  it('uses the current extension data-request headers without browser-only headers', async () => {
    let init: RequestInit | undefined;
    const request = (async (_input: string | URL | Request, requestInit?: RequestInit) => {
      init = requestInit;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await requestSimilarweb('example.com', request, new Date('2026-12-19T00:00:00Z'));
    expect(extensionHeaders).toEqual({ 'content-type': 'application/json', 'x-extension-version': '6.12.27' });
    expect(init?.headers).toMatchObject(extensionHeaders);
    expect(init?.headers).not.toHaveProperty('accept');
    expect(init?.headers).not.toHaveProperty('origin');
    expect(init?.headers).not.toHaveProperty('user-agent');
    expect(init?.headers).toHaveProperty('x-sw-ctx');
  });

  it('keeps only safe CloudFront diagnostics and never captures body or request identifiers', () => {
    const meta = responseMetadata(
      new Response('secret provider body', {
        status: 403,
        headers: {
          server: 'CloudFront',
          'x-cache': 'Error from cloudfront',
          'x-amz-cf-pop': 'NRT57-P1',
          'x-amz-cf-id': 'request-id-must-not-be-saved',
          'set-cookie': 'credential=must-not-be-saved',
          'content-type': 'application/json',
        },
      }),
    );
    expect(meta).toMatchObject({
      diagnosticsVersion: '1',
      provider: 'CloudFront',
      'x-cache': 'Error from cloudfront',
      'x-amz-cf-pop': 'NRT57-P1',
    });
    expect(JSON.stringify(meta)).not.toContain('secret');
    expect(JSON.stringify(meta)).not.toContain('request-id');
    expect(JSON.stringify(meta)).not.toContain('credential');
    expect(meta).not.toHaveProperty('x-amz-cf-id');
  });
});
