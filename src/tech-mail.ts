import type { MxRecord } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { publicDomain } from './similarweb.ts';

const PROVIDERS = {
  google: /^(?:smtp\.google\.com|(?:alt[1-4]\.)?aspmx\.l\.google\.com|aspmx[2-5]\.googlemail\.com)$/i,
  'microsoft-365': /\.mail\.protection\.outlook\.com$/i,
};

export type MailProvider = keyof typeof PROVIDERS;
export const MAIL_PROVIDER_LABEL: Record<MailProvider, string> = { google: 'Google', 'microsoft-365': 'Microsoft 365' };
export type DnsMail = { checkedAt: string; providers: MailProvider[] };
export type MailLookup = (domain: string) => Promise<DnsMail | null>;

const resolver = new Resolver({ timeout: 2500, tries: 1 });

export async function lookupDnsMail(
  domain: string,
  resolveMx: (name: string) => Promise<MxRecord[]> = resolver.resolveMx.bind(resolver),
  now = () => new Date(),
): Promise<DnsMail | null> {
  if (publicDomain(domain) !== domain) return null;
  let records: MxRecord[];
  try {
    records = await resolveMx(`${domain}.`);
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code !== 'ENODATA' && code !== 'ENOTFOUND') return null;
    records = [];
  }
  const providers = (Object.keys(PROVIDERS) as MailProvider[]).filter((provider) =>
    records.some(({ exchange }) => PROVIDERS[provider].test(exchange.replace(/\.$/, ''))),
  );
  return { checkedAt: now().toISOString(), providers };
}
