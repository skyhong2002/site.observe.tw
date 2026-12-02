import { type CollectorClaim, nextCollectorDomain } from './collector-domain.ts';
import type { collectorSchedule } from './collector-schedule.ts';
import { type Pool, rows } from './db.ts';
import type { distributedStatus } from './distributed-collectors.ts';
import { type Candidate, dueDomains } from './scheduler.ts';

type NodeSchedule = { node: string; enabled: boolean; schedule: ReturnType<typeof collectorSchedule> };

/** One proposed domain per node, in next-send order. This never reserves work or grants permission. */
export function forecastCollectorRequests(
  nodes: NodeSchedule[],
  domains: string[],
  claims: CollectorClaim[],
  pending: { domain: string; node_id?: string | null }[],
  now: Date,
) {
  const forecasts = new Map<string, { domain: string; expectedAt: string | null; generatedAt: string }>();
  const proposed = [...pending];
  const ordered = nodes
    .filter((n) => n.enabled && n.schedule.reason !== 'disabled')
    .sort((a, b) => (Date.parse(a.schedule.restartAt ?? '') || Infinity) - (Date.parse(b.schedule.restartAt ?? '') || Infinity));
  for (const n of ordered) {
    if (pending.some((p) => p.node_id === n.node)) continue;
    const expectedAt = n.schedule.restartAt;
    const domain = nextCollectorDomain(n.node, domains, claims, proposed, expectedAt ? new Date(expectedAt) : now);
    if (!domain) continue;
    forecasts.set(n.node, { domain, expectedAt, generatedAt: now.toISOString() });
    proposed.push({ domain });
  }
  return forecasts;
}

export async function collectorForecastStatus(
  pool: Pool,
  distributed: NonNullable<Awaited<ReturnType<typeof distributedStatus>>>,
  candidates: Candidate[],
  now: Date,
  releaseDay?: number,
) {
  const [claims, pending] = await Promise.all([
    rows<CollectorClaim>(pool, 'SELECT domain,node_id,until_at,affinity FROM collector_claims'),
    rows<{ domain: string; node_id: string | null }>(pool, "SELECT domain,node_id FROM sends WHERE outcome='pending'"),
  ]);
  const forecasts = forecastCollectorRequests(
    distributed.policies,
    dueDomains(candidates, now, Infinity, releaseDay),
    claims,
    pending,
    now,
  );
  return {
    ...distributed,
    policies: distributed.policies.map((n) => ({ ...n, nextRequest: forecasts.get(n.node) ?? null })),
  };
}
