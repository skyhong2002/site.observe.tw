import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { ContributorData } from '../src/contributor.ts';
import { createPool, inTransaction, type Pool, rows } from '../src/db.ts';
import { savePanelMonths } from '../src/panel-record.ts';
import { type PanelReply, PROFILE_IDS } from '../src/panel-wire.ts';
import { statusOutcome } from '../src/request-diagnostics.ts';
import { panelObservation, zeroRecord } from '../src/xvfb.ts';

// Input is limited to the normalized fields emitted by panelShares on the dedicated host.
// Recheck job identity, authorization window and original outcome before accepting a cache hit.
interface Hit {
  id: number;
  node: string;
  p: string;
  date: number;
  shares: NonNullable<PanelReply['shares']>;
}
export async function backfillPanel(pool: Pool, hit: Hit, apply = false) {
  const { id, node, p, date, shares } = hit;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(date) || !PROFILE_IDS.includes(p)) return 'invalid';
  return inTransaction(pool, async (conn) => {
    const [send] = await rows<{
      domain: string;
      target_month: string;
      node_id: string;
      profile: string;
      permit_at: Date;
      result: string;
      done: number;
      zero: string;
      source: string;
      gaps: string | Record<string, string> | null;
    }>(
      conn,
      `
      SELECT domain,target_month,node_id,permit_at,${statusOutcome} AS result,
      JSON_VALUE(response_meta,'$.panelProfile') profile,JSON_VALUE(response_meta,'$.panelSummarySource') source,
      JSON_VALUE(response_meta,'$.panelNoEstimate') AS zero,JSON_QUERY(response_meta,'$.panelGaps') gaps,
      JSON_QUERY(response_meta,'$.panelEvidence') IS NOT NULL AS done
      FROM sends WHERE id=? AND permit_at IS NOT NULL AND JSON_VALUE(response_meta,'$.httpClient')='xvfb'
      AND (http_status=200 OR (http_status IS NULL AND JSON_VALUE(response_meta,'$.panelCacheHttpStatus')='200'))
      AND COALESCE(JSON_VALUE(response_meta,'$.panelLimit'),'') NOT IN ('1','true')
      AND (outcome<>'error' OR NOT EXISTS(SELECT 1 FROM contributor_jobs WHERE send_id=? AND consumed_at IS NULL))
      ${apply ? 'FOR UPDATE' : ''}`,
      [id, id],
    );
    if (
      !send ||
      send.node_id !== node ||
      send.profile !== p ||
      send.domain !== shares.domain ||
      send.target_month !== shares.month ||
      date < send.permit_at.getTime() - 6500 ||
      date > send.permit_at.getTime() + 75000 ||
      !['ok', 'no-estimate', 'no-data', 'error'].includes(send.result)
    )
      return 'mismatch';
    if (send.done) return 'existing';
    if (shares.noEstimate ? send.result === 'ok' : send.zero === '1' || send.result === 'no-data') return 'conflict';
    if (!shares.noEstimate && !shares.fallback) return 'invalid';
    const observed = new Date(date);
    const reply = { shares, status: 200, retryAt: null, summary: '' };
    let prior: Parameters<typeof panelObservation>[4];
    if (!shares.noEstimate) {
      const [original] = await rows<{ payload: string | ContributorData }>(
        conn,
        `SELECT payload FROM contributor_observations
        WHERE domain=? AND target_month=? AND source_node='xvfb-panel' AND source_version='xvfb-6.12.27'
        AND fetched_at BETWEEN DATE_SUB(?,INTERVAL 7 SECOND) AND DATE_ADD(?,INTERVAL 90 SECOND) LIMIT 1`,
        [send.domain, send.target_month, send.permit_at, send.permit_at],
      );
      if (send.result === 'ok' && !original) return 'unmatched';
      if (original) {
        const payload = typeof original.payload === 'string' ? JSON.parse(original.payload) : original.payload;
        const visits = payload.visits;
        // Legacy snapshots stored the expanded display number, not its K/M/B suffix.
        // The last nonzero digit bounds the coarsest possible rounding unit.
        const unit = visits < 1000 ? 0 : Math.min(1e9, 10 ** (String(visits).match(/0+$/)?.[0].length ?? 0));
        if (Math.abs(visits - shares.fallback!.visits) > unit / 2) return 'conflict';
        prior = { payload, gaps: typeof send.gaps === 'string' ? JSON.parse(send.gaps) : (send.gaps ?? {}), source: send.source };
      }
    }
    const result = shares.noEstimate ? null : panelObservation(reply, shares.domain, shares.month, observed, prior);
    const evidence = result?.evidence ?? zeroRecord(reply, shares.domain, shares.month);
    if (!evidence) return 'invalid';
    if (apply) {
      await savePanelMonths(conn, send.domain, observed.toISOString(), new Date(), evidence, result?.observation);
      // Replace the gap map as a unit. Never rewrite HTTP, outcome, allowance or retry state.
      await conn.query(`UPDATE sends SET response_meta=JSON_MERGE_PATCH(JSON_REMOVE(response_meta,'$.panelGaps'),?) WHERE id=?`, [
        JSON.stringify({
          panelEvidence: evidence,
          panelBackfilled: result && send.result === 'error' ? 1 : undefined,
          panelGaps: result?.gaps,
          panelFields: result?.observation.fields.length,
          targetMonthComplete: result?.complete,
        }),
        id,
      ]);
    }
    return result ? 'enriched' : 'signals';
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const pool = createPool();
  const counts: Record<string, number> = {};
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const status = await backfillPanel(pool, JSON.parse(line), process.argv[2] === '--apply');
      counts[status] = (counts[status] ?? 0) + 1;
    }
    console.log(JSON.stringify(counts));
  } finally {
    await pool.end();
  }
}
