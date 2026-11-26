import { describe, expect, it, vi } from 'vitest';
import { lookupDnsMail } from '../src/tech-mail.ts';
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
});
