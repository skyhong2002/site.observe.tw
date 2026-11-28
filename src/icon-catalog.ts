import { chunk, type Pool, rows } from './db.ts';
import type { iconStore } from './icons.ts';
import { publicDomain } from './similarweb.ts';

const sources = [
  ['watches', 'domain'],
  ['traffic_months', 'domain'],
  ['sheet_rows', 'domain'],
  ['radar_ranks', 'domain'],
  ['site_metadata', 'domain'],
  ['similarsites_edges', 'similar'],
] as const;

export const knownIconDomain = async (pool: Pick<Pool, 'query'>, domain: string) => {
  const [entry] = await rows<{ known: number }>(
    pool,
    `SELECT (${sources.map(([table, field]) => `EXISTS (SELECT 1 FROM ${table} WHERE ${field} = ?)`).join(' OR ')}) AS known`,
    sources.map(() => domain),
  );
  return !!entry?.known;
};

export async function iconDomains(pool: Pick<Pool, 'query'>) {
  const list = await rows<{ domain: string }>(
    pool,
    `SELECT domain FROM (
      SELECT domain, 0 AS priority, MAX(requested_at) AS observed FROM watches WHERE requester = 'manual' AND kind = 'watch' GROUP BY domain
      UNION ALL SELECT similar, 1, MAX(fetched_at) FROM similarsites_edges GROUP BY similar
      ${sources
        .slice(0, -1)
        .map(([table]) => `UNION ALL SELECT DISTINCT domain, 2, NULL FROM ${table} WHERE domain IS NOT NULL`)
        .join('\n')}
    ) AS domains GROUP BY domain ORDER BY MIN(priority), MAX(observed) DESC, domain`,
  );
  return list.map(({ domain }) => domain).filter((domain) => publicDomain(domain) === domain);
}

export async function refreshMissingIcons(pool: Pool, icons: ReturnType<typeof iconStore>, limit: number) {
  const pending: string[] = [];
  for (const batch of chunk(await iconDomains(pool), 100)) {
    const due = await Promise.all(batch.map(async (domain) => ((await icons.missing(domain)) ? domain : null)));
    pending.push(...due.filter((domain): domain is string => !!domain));
    if (pending.length >= limit) break;
  }
  const tally = { tried: 0, found: 0, failed: 0 };
  for (const batch of chunk(pending.slice(0, limit), 6)) {
    const results = await Promise.allSettled(batch.map((domain) => icons(domain)));
    tally.tried += results.length;
    tally.found += results.filter((result) => result.status === 'fulfilled' && result.value).length;
    tally.failed += results.filter((result) => result.status === 'rejected').length;
  }
  return tally;
}
