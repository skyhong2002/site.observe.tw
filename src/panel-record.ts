import {
  type ContributorData,
  type ContributorPayload,
  createContributorPayload,
  saveObservation,
  validateContributorPayload,
} from './contributor.ts';
import { type Pool, rows } from './db.ts';
import { type PanelEvidence, validateEvidence } from './panel-evidence.ts';
import { type PanelReply, validPanelMetrics } from './panel-wire.ts';

export interface PanelRecord extends PanelEvidence {
  month: string;
  payloadHash?: string;
  display?: Pick<ContributorData, 'visits' | 'bounceRate' | 'pagesPerVisit' | 'timeOnSite'>;
  precision?: Record<string, string>;
  signals?: Pick<ContributorData, 'channels' | 'countries'>;
}

export function recordFor(shares: PanelReply['shares'], domain: string, month: string, zero: boolean) {
  if (!shares?.evidence || shares.domain !== domain || shares.month !== month || !!shares.noEstimate !== zero) return;
  const evidence = validateEvidence(shares.evidence, domain, month);
  const visits = zero ? 0 : validPanelMetrics(shares.fallback)?.visits;
  if (visits === undefined || evidence.visits[month] !== visits || (zero && shares.fallback)) return;
  return { ...evidence, month } as PanelRecord;
}

// Apply the visitor estimate and any earlier months in the send's transaction.
// Zero is a provider sentinel only for visits, never publish its traffic shares.
export async function savePanelMonths(
  conn: Pick<Pool, 'query'>,
  domain: string,
  fetchedAt: string,
  now: Date,
  record?: PanelRecord,
  observation?: ContributorPayload,
) {
  if (observation) await saveObservation(conn, observation, now);
  if (!record) return;
  for (const [targetMonth, visits] of Object.entries(record.visits)) {
    if (targetMonth >= record.month || !visits) continue;
    const payload = createContributorPayload({
      domain,
      targetMonth,
      fetchedAt,
      sourceNode: 'xvfb-panel',
      sourceVersion: 'xvfb-history',
      responseStatus: 200,
      payload: { visits },
    });
    const checked = validateContributorPayload(payload, 'xvfb-panel', now);
    if (checked.ok) await saveObservation(conn, checked.payload, now);
  }
}

export async function sitePanelRecords(pool: Pool, domain: string, canonical: Map<string, ContributorPayload>) {
  const list = await rows<{ evidence: PanelRecord | string }>(
    pool,
    `SELECT JSON_QUERY(response_meta,'$.panelEvidence') evidence FROM sends
    WHERE domain=? AND JSON_VALUE(response_meta,'$.httpClient')='xvfb' AND (http_status=200 OR (http_status IS NULL AND JSON_VALUE(response_meta,'$.panelCacheHttpStatus')='200'))
    AND JSON_QUERY(response_meta,'$.panelEvidence') IS NOT NULL ORDER BY at DESC,id DESC`,
    [domain],
  );
  const months = new Map<string, PanelRecord>();
  for (const row of list) {
    const r: PanelRecord = typeof row.evidence === 'string' ? JSON.parse(row.evidence) : row.evidence;
    const chosen = canonical.get(r.month);
    if (r.payloadHash && (chosen?.sourceNode !== 'xvfb-panel' || chosen.payloadHash !== r.payloadHash)) continue;
    if (!months.has(r.month) || (!months.get(r.month)?.payloadHash && r.payloadHash)) months.set(r.month, r);
  }
  return months;
}
