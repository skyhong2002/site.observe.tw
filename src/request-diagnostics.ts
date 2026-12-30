import { type Pool, rows } from './db.ts';

// Applies to Xvfb sends for the same domain and target month across all nodes.
export const sharedPanelWait = `(s.outcome='no-data' OR (s.outcome='error' AND JSON_VALUE(s.response_meta,'$.panelNoEstimate')=1))`;

// Display only. A cached 200 can supply missing HTTP evidence, never override a refusal or an error.
export const statusOutcome = `CASE
  WHEN (outcome='refused' OR COALESCE(http_status,0) IN (401,403,429)
    OR COALESCE(JSON_VALUE(response_meta,'$.reason'),'')='quota-exceeded'
    OR COALESCE(JSON_VALUE(response_meta,'$.quotaExceeded'),'') IN ('true','1')
    OR COALESCE(JSON_VALUE(response_meta,'$.exceeded'),'') IN ('true','1')) THEN 'refused'
  WHEN outcome='no-data' AND JSON_VALUE(response_meta,'$.httpClient')='xvfb'
    AND JSON_VALUE(response_meta,'$.panelNoEstimate')='1'
    AND COALESCE(JSON_VALUE(response_meta,'$.panelLimit'),'') NOT IN ('true','1')
    AND (http_status=200 OR (http_status IS NULL AND JSON_VALUE(response_meta,'$.panelCacheHttpStatus')='200'))
    THEN 'no-estimate'
  WHEN outcome='ok' AND JSON_VALUE(response_meta,'$.reason')='no-data' THEN 'no-data'
  ELSE outcome END`;

export function requestCounts(activity: { bucket: string; n: number }[]) {
  const counts = new Map(activity.map((row) => [row.bucket, Number(row.n)]));
  const requests = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const successfulRequests = counts.get('ok') ?? 0;
  const noEstimate = counts.get('no-estimate') ?? 0;
  const refused = counts.get('refused') ?? 0;
  const pending = counts.get('pending') ?? 0;
  return {
    requests,
    successfulRequests,
    noEstimate,
    refused,
    failed: requests - successfulRequests - noEstimate - refused - pending,
    pending,
  };
}

/** Read saved sends only. Old rows remain unknown; never invent a route or missing provider headers. */
export async function recentRequestDiagnostics(pool: Pool) {
  const requests = await rows<{
    id: number;
    domain: string;
    at: Date;
    outcome: string;
    http_status: number | null;
    response_meta: string | Record<string, unknown> | null;
  }>(pool, `SELECT id,domain,at,${statusOutcome} AS outcome,http_status,response_meta FROM sends ORDER BY id DESC LIMIT 24`);
  return requests.map((request) => {
    const meta: Record<string, unknown> =
      typeof request.response_meta === 'string' ? JSON.parse(request.response_meta) : (request.response_meta ?? {});
    const text = (key: string) => (typeof meta[key] === 'string' ? meta[key].slice(0, 256) : null);
    const node = text('sourceNode');
    const sourceNode = node && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(node) ? node : null;
    const route = text('egressRoute');
    return {
      sendId: request.id,
      at: request.at.toISOString(),
      domain: request.domain,
      outcome: request.outcome,
      httpStatus: request.http_status,
      sourceNode,
      egressRoute:
        ['direct', 'vessel-tokyo', 'vessel-singapore'].includes(route ?? '') || (sourceNode && route === `contributor:${sourceNode}`)
          ? route
          : null,
      httpClient: ['node-fetch', 'curl', 'contributor-docker'].includes(text('httpClient') ?? '') ? text('httpClient') : null,
      experiment: text('egressExperiment'),
      diagnosticsRecorded: text('diagnosticsVersion') === '1',
      provider: text('provider') === 'CloudFront' ? 'CloudFront' : null,
      cache: text('x-cache'),
      pop: text('x-amz-cf-pop'),
      contentType: text('content-type'),
      retryAfter: text('retry-after'),
      retrySource: text('retrySource'),
      quotaExceeded: text('reason') === 'quota-exceeded',
      latestMonth: text('latestMonth'),
      latestProfileMonth: text('latestProfileMonth'),
    };
  });
}
