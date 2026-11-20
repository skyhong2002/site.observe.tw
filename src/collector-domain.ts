export type CollectorClaim = { domain: string; node_id: string; until_at: Date; affinity: number };

/** Shared by dispatch and read-only forecasts; an affinity survives its minimum wait. */
export function nextCollectorDomain(node: string, domains: string[], claims: CollectorClaim[], pending: { domain: string }[], at: Date) {
  const unavailable = new Set([
    ...pending.map((p) => p.domain),
    ...claims.filter((c) => c.until_at > at || (c.affinity && c.node_id !== node)).map((c) => c.domain),
  ]);
  return domains.find((domain) => !unavailable.has(domain)) ?? null;
}
