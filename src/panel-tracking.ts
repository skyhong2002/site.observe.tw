import { type Pool, rows } from './db.ts';
import { statusOutcome } from './request-diagnostics.ts';
import type { RunConfig } from './scheduler.ts';

const HOUR = 3_600_000;
export const CONFIRM_HOURS = 7 * 24;
export type PanelKind = 'ok' | 'no-estimate' | 'no-data' | 'error' | 'browser' | 'old-month' | 'refused' | 'pending';
interface RecordRow {
  domain: string;
  at: Date;
  result: PanelKind;
  http_status: number | null;
  issue: string | null;
  repaired: number;
  upgrade: number;
  awaiting: number;
  gaps: Record<string, string> | string | null;
  limited: string | null;
  zero: string | null;
  verifiedZero: number | null;
  node_id: string;
}

// Fold the original reservations, not callbacks. A late reply changes one row in place.
// Historical four-field observations may get one upgrade, even if another source wins canonical selection.
export async function panelHistory(pool: Pool, month: string, now: Date) {
  const records = await rows<RecordRow>(
    pool,
    `SELECT s.domain,s.at,s.http_status,s.node_id,JSON_VALUE(s.response_meta,'$.panelNoEstimate') AS zero,${statusOutcome} AS result,
    JSON_VALUE(s.response_meta,'$.panelIssue') AS issue,JSON_VALUE(s.response_meta,'$.panelLimit') AS limited,
    (s.http_status=200 AND s.permit_at IS NOT NULL
      AND JSON_VALUE(s.response_meta,'$.panelEvidence.month')=s.target_month
      AND JSON_VALUE(s.response_meta,CONCAT('$.panelEvidence.visits."',s.target_month,'"'))='0') AS verifiedZero,
    JSON_QUERY(s.response_meta,'$.panelGaps') AS gaps,
    JSON_VALUE(s.response_meta,'$.panelBackfilled')=1 AS repaired,
    (s.outcome='ok' AND JSON_VALUE(s.response_meta,'$.panelFields') IS NULL AND EXISTS (
      SELECT 1 FROM contributor_observations o WHERE o.domain=s.domain AND o.target_month=s.target_month
      AND o.source_node='xvfb-panel' GROUP BY o.domain,o.target_month HAVING MAX(JSON_LENGTH(o.fields))=4)) AS upgrade,
    (s.outcome='error' AND s.permit_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM contributor_jobs j WHERE j.send_id=s.id AND j.consumed_at IS NULL
      AND (j.completed_at IS NULL OR JSON_VALUE(j.result,'$.error') IS NULL))) AS awaiting
    FROM sends s WHERE s.target_month=? AND s.at<=? AND JSON_VALUE(s.response_meta,'$.httpClient')='xvfb'
    ORDER BY s.at,s.id`,
    [month, now],
  );
  const groups = new Map<string, RecordRow[]>();
  for (const row of records) {
    const history = groups.get(row.domain) ?? [];
    history.push(row);
    groups.set(row.domain, history);
  }
  return groups;
}

function kind(row: RecordRow): PanelKind {
  if (row.awaiting || row.result === 'pending') return 'pending';
  if (row.result === 'refused' || ['1', 'true'].includes(row.limited ?? '')) return 'refused';
  if (row.repaired) return 'ok';
  if (row.result === 'error' && (row.issue === 'old-month' || row.issue === 'browser')) return row.issue;
  return row.result;
}

export function panelPlan(history: RecordRow[], config: RunConfig) {
  const events = history.map((row) => ({ at: row.at.toISOString(), result: kind(row), httpStatus: row.http_status }));
  const attempts = events.filter((e) => e.result !== 'refused' && e.result !== 'pending');
  const charged = attempts.filter((e) => e.result !== 'old-month');
  const last = attempts.at(-1);
  const latest = events.at(-1);
  const saved = history.findLast((r) => kind(r) === 'ok' && (!r.upgrade || r.repaired));
  const collecting = events.some((e) => e.result === 'pending');
  const errors = charged.filter((e) => ['error', 'browser', 'no-data'].includes(e.result));
  // A caption failure stays an error for diagnostics and the first retry. Two
  // independent, validated same-month zeros can still close the collection.
  const final =
    charged.length >= 2 &&
    history
      .filter((r) => !['refused', 'pending', 'old-month'].includes(kind(r)))
      .slice(-2)
      .every(
        (r) =>
          kind(r) === 'no-estimate' || (kind(r) === 'error' && (!r.issue || r.issue === 'parse') && r.zero === '1' && r.verifiedZero === 1),
      );
  let hours = 0;
  let manual = false;
  if (last?.result === 'no-estimate') hours = CONFIRM_HOURS;
  else if (last?.result === 'old-month') hours = config.probeIntervalHours;
  else if (last && ['browser', 'error', 'no-data'].includes(last.result)) {
    const delays = last.result === 'browser' ? [0.5, 6, 24] : [6, 24];
    const failures = errors.filter((e) => e.result === last.result).length;
    manual = failures > delays.length || errors.length > config.collectionMaxAttempts;
    hours = delays[failures - 1] ?? 0;
    if (last.result === 'no-data' && last.httpStatus === null && failures === 1) hours = config.collectionRetryHours;
  }
  const row = history.findLast((r) => !['pending', 'refused'].includes(kind(r)));
  // Historical unclassified browser errors had a node-local one-day hold.
  // Do not invent a shared parse failure from a missing response.
  if (row?.result === 'error' && row.http_status === null && !row.issue && row.zero !== '1' && !row.repaired) {
    hours = config.collectorNode === row.node_id ? 24 : 0;
    manual = errors.length >= config.collectionMaxAttempts;
  }
  const gaps: Record<string, string> = typeof saved?.gaps === 'string' ? JSON.parse(saved.gaps) : (saved?.gaps ?? {});
  return {
    events,
    attempts: attempts.length,
    budget: charged.length,
    last,
    latest,
    collecting,
    manual,
    final,
    parseError: row?.issue === 'parse' && row.result === 'error',
    saved: !!saved,
    gaps,
    until: last && hours ? Date.parse(last.at) + hours * HOUR : 0,
  };
}
