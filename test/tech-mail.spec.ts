import { load } from 'cheerio';
import { describe, expect, it, vi } from 'vitest';
import { tw } from '../src/pages.ts';
import { type DnsMail, lookupDnsMail } from '../src/tech-mail.ts';
import { techDomainPage } from '../src/tech-pages.ts';
import { scanDomain } from '../src/tech-scan.ts';
import { compileVocabulary } from '../src/wappalyzer.ts';

const at = new Date('2026-11-26T14:00:00Z');
const result = { checkedAt: at.toISOString(), providers: ['google', 'microsoft-365'] } as const;

describe('MX mail evidence', () => {
  it('recognizes provider MX hosts, not custom hosts, null MX or lookalikes', async () => {
    const unrelated = [
      'mail.customer.tw',
      '.',
      'aspmx.l.google.com.example.org',
      'tenant.notmail.protection.outlook.com',
      'lookalike-smtp.google.com',
    ];
    const answers = (hosts: string[]) => hosts.map((exchange) => ({ priority: 10, exchange }));
    const get = vi.fn(async () =>
      answers(['ASPMX2.GOOGLEMAIL.COM.', 'smtp.google.com', 'tenant.mail.protection.outlook.com.', ...unrelated]),
    );
    expect(await lookupDnsMail('customer.tw', get, () => at)).toEqual(result);
    expect(get).toHaveBeenCalledExactlyOnceWith('customer.tw.');
    expect(
      await lookupDnsMail(
        'customer.tw',
        async () => answers(unrelated),
        () => at,
      ),
    ).toEqual({ checkedAt: result.checkedAt, providers: [] });
  });

  it('keeps DNS errors distinct from an authoritative miss and rejects non-domain input', async () => {
    const noData = async () => {
      throw Object.assign(new Error('no MX'), { code: 'ENODATA' });
    };
    const timeout = vi.fn(async () => {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
    });
    expect(await lookupDnsMail('customer.tw', noData, () => at)).toEqual({ checkedAt: result.checkedAt, providers: [] });
    expect(await lookupDnsMail('https://customer.tw/path', timeout)).toBeNull();
    expect(timeout).not.toHaveBeenCalled();
    expect(await lookupDnsMail('customer.tw', timeout)).toBeNull();
  });

  it('adds MX evidence to a blocked attempt without creating homepage detections', async () => {
    const rules = compileVocabulary({}, 'test', {});
    const lookup = vi.fn(async () => ({ ...result, providers: [...result.providers] }));
    const fetch = (status: number) => async () => ({ url: 'https://customer.tw/', status, html: '<html></html>', headers: {} });
    expect(await scanDomain('customer.tw', rules, fetch(200), at, undefined, lookup)).not.toHaveProperty('dnsMail');
    expect(await scanDomain('customer.tw', rules, fetch(503), at, undefined, lookup)).not.toHaveProperty('dnsMail');
    expect(lookup).not.toHaveBeenCalled();
    expect(await scanDomain('customer.tw', rules, fetch(403), at, undefined, lookup)).toMatchObject({
      status: 'blocked',
      httpStatus: 403,
      detections: [],
      dnsMail: result,
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('customer.tw');
  });

  it('shows the time of a completed MX lookup even when no provider matches', async () => {
    const domain = 'customer.tw';
    const rules = compileVocabulary({}, 'test', {});
    const blocked = async () => ({ url: `https://${domain}/`, status: 403, html: '<html></html>', headers: {} });
    const attemptedAt = new Date('2026-11-26T13:00:00Z');
    const render = async (dnsMail: DnsMail | null) => {
      const scan = await scanDomain(domain, rules, blocked, attemptedAt, undefined, async () => dnsMail);
      const page = techDomainPage(
        domain,
        null,
        { ...scan, domain, lastAttemptAt: scan.at, observedAt: null, origin: 'traffic', dnsMail: scan.dnsMail ?? null },
        true,
        { signedIn: false, loginEnabled: false },
      );
      const $ = load(page);
      return $('h2')
        .filter((_, heading) => $(heading).text() === 'DNS 郵件線索')
        .parent()
        .text();
    };

    const unmatched = await render({ checkedAt: result.checkedAt, providers: [] });
    expect(unmatched).toContain('這次 MX 查詢未辨識出 Google 或 Microsoft 365 的收信主機。');
    expect(unmatched).toContain(`${tw(result.checkedAt)} 查詢`);
    expect(await render({ ...result, providers: [...result.providers] })).toContain('公開 DNS 的 MX 紀錄指向 Google、Microsoft 365。');
    expect(await render(null)).toBe('');
  });
});
